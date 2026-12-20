/**
 * Reconciliation API Routes
 * Handles reconciliation runs and matches
 */

import { Router, Response } from "express";
import rateLimit from "express-rate-limit";
import { AuthRequest } from "../../middleware/auth";
import { enforceFreezeState } from "../../middleware/governance";
import { requirePermission } from "../../middleware/authorization";
import { Permission } from "../../infrastructure/security/Permissions";
import { logError, logInfo } from "../../utils/logger";
import { isApiError, ValidationError } from "../../utils/typed-errors";
import { sendProblemJson } from "../../utils/problem-json";
import { runReconciliation } from "../../services/ingestion/reconciliation-matcher";
import { queryWithTenant } from "../../db";
import { ReconciliationConfig } from "../../services/ingestion/types";
import {
  buildWorkbenchItem,
  compareWorkbenchRuns,
  ReviewState,
} from "./reconciliation-trust-contract";
import { prisma } from "../../infrastructure/db/prisma";
import { z } from "zod";
import {
  analyzeCrossRailSettlementGraph,
  decodeMergedRunsCursor,
  encodeMergedRunsCursor,
  fetchMergedReconciliationRunsPage,
  MergedRunsCursorError,
  resolveReconciliationRunForTenant,
  serializeV1ReconciliationRunDetail,
  type CrossRailProcessorEvent,
  type PlaidBankSettlementSweep,
} from "@settler/reconciliation-core";
import {
  canonicalSha384,
  signArchiveSeal,
  signDetachedEnvelope,
  signHybrid,
  type DetachedSignatureEnvelope,
} from "@settler/proofs";

const router: Router = Router();

const crossRailRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30, // max 30 requests per window per IP
  standardHeaders: true,
  legacyHeaders: false,
});

function paramString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) {
    return value[0] ?? "";
  }
  return value ?? "";
}

const WRONG_RUN_KIND = "RECONCILIATION_WRONG_RUN_KIND";
const CURSOR_INVALID = "RECONCILIATION_CURSOR_INVALID";

/** POST /run JSON body (partial validation; config fields validated below). */
type ReconciliationRunRequestBody = {
  ingestionId?: unknown;
  config?: unknown;
  jobId?: unknown;
  templateId?: unknown;
};

function optionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t === "" ? undefined : t;
}

/** Normalize ingestion id from JSON (string or finite number, matching typical clients). */
function coerceIngestionId(value: unknown): string | null {
  if (typeof value === "string") {
    const t = value.trim();
    return t === "" ? null : t;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

type IngestionWorkbenchGate =
  | { ok: true }
  | { ok: false; problem: Parameters<typeof sendProblemJson>[2] }
  | { ok: false; notFound: true };

async function gateIngestionRunForWorkbench(
  runId: string,
  tenantId: string
): Promise<IngestionWorkbenchGate> {
  const resolution = await resolveReconciliationRunForTenant(prisma, tenantId, runId);
  if (resolution.kind === "ambiguous_uuid_collision") {
    return {
      ok: false,
      problem: {
        status: 409,
        title: "UUID collision",
        detail:
          "The same UUID exists as both a recon job and an ingestion-scoped reconciliation run. Resolve the duplicate rows before using workbench APIs.",
        code: "RECONCILIATION_UUID_COLLISION",
        extra: {
          duplicate_uuid: runId,
          recon_job_id: resolution.jobId,
          reconciliation_run_id: resolution.ingestionRunId,
        },
      },
    };
  }
  if (resolution.kind === "not_found") {
    return { ok: false, notFound: true };
  }
  if (resolution.kind === "recon_job") {
    return {
      ok: false,
      problem: {
        status: 409,
        title: "Wrong run kind for workbench",
        detail:
          "This UUID refers to a persisted recon job (recon_jobs). Workbench, compare, and export endpoints apply to ingestion reconciliation runs (reconciliation_runs) only.",
        code: WRONG_RUN_KIND,
        extra: {
          requested_run_id: runId,
          resolved_run_kind: "recon_job",
          hint: "Use GET /api/v1/reconciliation/runs/:id for canonical job/run detail.",
        },
      },
    };
  }
  return { ok: true };
}

function respondIngestionWorkbenchGate(
  req: AuthRequest,
  res: Response,
  gate: IngestionWorkbenchGate
): boolean {
  if (gate.ok) return true;
  if ("notFound" in gate && gate.notFound) {
    res.status(404).json({
      error: "Not Found",
      message: "Reconciliation run not found",
      traceId: req.traceId,
    });
    return false;
  }
  if ("problem" in gate) {
    sendProblemJson(req, res, gate.problem);
    return false;
  }
  return false;
}

/**
 * POST /api/v1/reconciliation/run
 * Run reconciliation for an ingestion
 */
router.post(
  "/run",
  enforceFreezeState(),
  requirePermission(Permission.JOBS_EXECUTE),
  async (req: AuthRequest, res: Response) => {
    try {
      const body = req.body as ReconciliationRunRequestBody;
      const config = body.config;
      const tenantId = req.tenantId!;
      const userId = req.userId!;

      const ingestionId = coerceIngestionId(body.ingestionId);
      if (!ingestionId) {
        sendProblemJson(req, res, {
          status: 400,
          title: "Validation Error",
          detail: "ingestionId is required (non-empty string or number)",
          code: "VALIDATION_ERROR",
          extra: { field: "ingestionId" },
        });
        return;
      }

      const rawConfig =
        config !== undefined &&
        config !== null &&
        typeof config === "object" &&
        !Array.isArray(config)
          ? (config as Record<string, unknown>)
          : {};
      const reconciliationConfig: ReconciliationConfig = {};
      const invalidConfigFields: string[] = [];

      const dateWindowDays = rawConfig.dateWindowDays;
      if (dateWindowDays !== undefined) {
        if (
          typeof dateWindowDays === "number" &&
          Number.isFinite(dateWindowDays) &&
          dateWindowDays >= 0
        ) {
          reconciliationConfig.dateWindowDays = dateWindowDays;
        } else {
          invalidConfigFields.push("config.dateWindowDays");
        }
      }

      const amountTolerance = rawConfig.amountTolerance;
      if (amountTolerance !== undefined) {
        if (
          typeof amountTolerance === "number" &&
          Number.isFinite(amountTolerance) &&
          amountTolerance >= 0
        ) {
          reconciliationConfig.amountTolerance = amountTolerance;
        } else {
          invalidConfigFields.push("config.amountTolerance");
        }
      }

      const fuzzyDescriptionThreshold = rawConfig.fuzzyDescriptionThreshold;
      if (fuzzyDescriptionThreshold !== undefined) {
        if (
          typeof fuzzyDescriptionThreshold === "number" &&
          Number.isFinite(fuzzyDescriptionThreshold) &&
          fuzzyDescriptionThreshold >= 0 &&
          fuzzyDescriptionThreshold <= 1
        ) {
          reconciliationConfig.fuzzyDescriptionThreshold = fuzzyDescriptionThreshold;
        } else {
          invalidConfigFields.push("config.fuzzyDescriptionThreshold");
        }
      }

      const requireExactAmount = rawConfig.requireExactAmount;
      if (requireExactAmount !== undefined) {
        if (typeof requireExactAmount === "boolean") {
          reconciliationConfig.requireExactAmount = requireExactAmount;
        } else {
          invalidConfigFields.push("config.requireExactAmount");
        }
      }

      if (invalidConfigFields.length > 0) {
        sendProblemJson(req, res, {
          status: 400,
          title: "Validation Error",
          detail: `Invalid config fields: ${invalidConfigFields.join(", ")}`,
          code: "VALIDATION_ERROR",
          extra: { fields: invalidConfigFields },
        });
        return;
      }

      const jobId = optionalNonEmptyString(body.jobId);
      const templateId = optionalNonEmptyString(body.templateId);

      const runId = await runReconciliation(
        ingestionId,
        tenantId,
        userId,
        jobId,
        templateId,
        reconciliationConfig
      );

      logInfo("Reconciliation run started", { runId, ingestionId, traceId: req.traceId });

      return res.status(201).json({
        runId,
        ingestionId,
        status: "running",
        config: Object.keys(reconciliationConfig).length > 0 ? reconciliationConfig : null,
        traceId: req.traceId,
      });
    } catch (error) {
      logError("Failed to run reconciliation", error, { traceId: req.traceId });
      if (isApiError(error)) {
        const extra: Record<string, unknown> = {};
        if (error instanceof ValidationError && error.field) {
          extra.field = error.field;
        }
        if (error.details !== undefined) {
          extra.details = error.details;
        }
        sendProblemJson(req, res, {
          status: error.statusCode,
          title: error.errorCode.replace(/_/g, " "),
          detail: error.message,
          code: error.errorCode,
          ...(Object.keys(extra).length > 0 ? { extra } : {}),
        });
        return;
      }
      return res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to run reconciliation",
        traceId: req.traceId,
      });
    }
  }
);

/**
 * GET /api/v1/reconciliation/runs
 * Merged list: recon jobs + ingestion reconciliation runs with dual-stream cursor pagination.
 */
router.get(
  "/runs",
  requirePermission(Permission.JOBS_READ),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantId!;
      const limitRaw = parseInt(String(req.query.limit || "50"), 10);
      const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 500) : 50;
      const cursorParam = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
      const runKindParam = typeof req.query.run_kind === "string" ? req.query.run_kind : "all";
      const runKind =
        runKindParam === "recon_job" || runKindParam === "ingestion_run" || runKindParam === "all"
          ? runKindParam
          : "all";

      let cursorState = null;
      if (cursorParam) {
        try {
          cursorState = decodeMergedRunsCursor(cursorParam);
        } catch (e: unknown) {
          sendProblemJson(req, res, {
            status: 400,
            title: "Invalid cursor",
            detail:
              e instanceof MergedRunsCursorError
                ? (e as any).message
                : e instanceof Error
                  ? (e as any).message
                  : "Invalid cursor",
            code: CURSOR_INVALID,
          });
          return;
        }
      }

      const page = await fetchMergedReconciliationRunsPage({
        prisma,
        tenantId,
        limit,
        cursorState,
        runKind,
        encodeCursor: encodeMergedRunsCursor,
      });

      logInfo("Reconciliation runs listed", {
        event: "reconciliation.runs_listed",
        tenantId,
        limit,
        run_kind: runKind,
        returned: page.pagination.returned,
        has_more: page.pagination.has_more,
        cursor_present: Boolean(cursorParam),
        traceId: req.traceId,
      });

      return res.json({
        contract_version: 1,
        runs: page.runs,
        next_cursor: page.next_cursor,
        pagination: page.pagination,
        response_meta: page.response_meta,
        traceId: req.traceId,
      });
    } catch (error) {
      logError("Failed to list reconciliation runs", error, { traceId: req.traceId });
      return res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to list reconciliation runs",
        traceId: req.traceId,
      });
    }
  }
);

/**
 * GET /api/v1/reconciliation/runs/:runId
 * Canonical reconciliation run detail (recon job or ingestion run), with legacy field names under legacy_v1.
 */
router.get(
  "/runs/:runId",
  requirePermission(Permission.JOBS_READ),
  async (req: AuthRequest, res: Response) => {
    try {
      const runId = paramString(req.params.runId);
      const tenantId = req.tenantId!;

      const resolution = await resolveReconciliationRunForTenant(prisma, tenantId, runId);

      if (resolution.kind === "ambiguous_uuid_collision") {
        sendProblemJson(req, res, {
          status: 409,
          title: "UUID collision",
          detail:
            "The same UUID exists as both a recon job and an ingestion-scoped reconciliation run. This is a data anomaly; do not treat either row as authoritative until resolved.",
          code: "RECONCILIATION_UUID_COLLISION",
          extra: {
            duplicate_uuid: runId,
            recon_job_id: resolution.jobId,
            reconciliation_run_id: resolution.ingestionRunId,
          },
        });
        return;
      }

      if (resolution.kind === "not_found") {
        return res.status(404).json({
          error: "Not Found",
          message: "Reconciliation run not found",
          traceId: req.traceId,
        });
      }

      const body = serializeV1ReconciliationRunDetail(resolution.detail);
      return res.json({ ...body, traceId: req.traceId });
    } catch (error) {
      logError("Failed to get reconciliation run", error, {
        traceId: req.traceId,
      });
      return res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to get reconciliation run",
        traceId: req.traceId,
      });
    }
  }
);

/**
 * GET /api/v1/reconciliation/runs/:runId/matches
 * Get reconciliation matches (ingestion reconciliation_runs only)
 */
router.get(
  "/runs/:runId/matches",
  requirePermission(Permission.JOBS_READ),
  async (req: AuthRequest, res: Response) => {
    try {
      const runId = paramString(req.params.runId);
      const tenantId = req.tenantId!;
      const gate = await gateIngestionRunForWorkbench(runId, tenantId);
      if (!respondIngestionWorkbenchGate(req, res, gate)) return;

      const limitRaw = parseInt(String(req.query.limit || "100"), 10);
      const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 500) : 100;
      const offsetRaw = parseInt(String(req.query.offset || "0"), 10);
      const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;
      const matchType = req.query.matchType as string | undefined;
      const reviewed = req.query.reviewed as string | undefined;

      let queryStr = `SELECT
      rm.id, rm.match_type, rm.confidence, rm.match_reason,
      rm.amount_diff, rm.date_diff, rm.reviewed, rm.reviewed_at,
      st.id as source_id, st.amount as source_amount, st.currency as source_currency,
      st.date as source_date, st.description as source_description,
      st.external_id as source_external_id,
      tt.id as target_id, tt.amount as target_amount, tt.currency as target_currency,
      tt.date as target_date, tt.description as target_description,
      tt.external_id as target_external_id
    FROM reconciliation_matches rm
    JOIN normalized_transactions st ON st.id = rm.source_transaction_id
    LEFT JOIN normalized_transactions tt ON tt.id = rm.target_transaction_id
    WHERE rm.run_id = $1 AND rm.tenant_id = $2`;

      const params: unknown[] = [runId, tenantId];

      if (matchType) {
        queryStr += ` AND rm.match_type = $${params.length + 1}`;
        params.push(matchType);
      }

      if (reviewed !== undefined) {
        queryStr += ` AND rm.reviewed = $${params.length + 1}`;
        params.push(reviewed === "true");
      }

      queryStr += ` ORDER BY rm.confidence DESC, st.date DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
      params.push(limit.toString(), offset.toString());

      const matches = await queryWithTenant(
        tenantId,
        queryStr,
        params as (string | number | boolean | Date | null)[]
      );

      const totalResults = await queryWithTenant(
        tenantId,
        `SELECT COUNT(*) as count
      FROM reconciliation_matches
      WHERE run_id = $1 AND tenant_id = $2`,
        [runId, tenantId]
      );

      const total = (totalResults[0] as { count: string }).count;

      return res.json({
        contract_version: 1,
        run_kind: "ingestion_run",
        matches: matches.map((m: Record<string, unknown>) => ({
          id: m.id as string,
          matchType: m.match_type as string,
          confidence: m.confidence as number,
          matchReason: m.match_reason as string | null,
          amountDiff: m.amount_diff as number | null,
          dateDiff: m.date_diff as number | null,
          reviewed: m.reviewed as boolean,
          reviewedAt: m.reviewed_at as Date | null,
          source: {
            id: m.source_id as string,
            amount: m.source_amount as number,
            currency: m.source_currency as string,
            date: m.source_date as Date,
            description: m.source_description as string | null,
            externalId: m.source_external_id as string | null,
          },
          target: m.target_id
            ? {
                id: m.target_id as string,
                amount: m.target_amount as number,
                currency: m.target_currency as string,
                date: m.target_date as Date,
                description: m.target_description as string | null,
                externalId: m.target_external_id as string | null,
              }
            : null,
        })),
        pagination: {
          limit,
          offset,
          total: parseInt(total),
        },
        traceId: req.traceId,
      });
    } catch (error) {
      logError("Failed to get reconciliation matches", error, {
        traceId: req.traceId,
      });
      return res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to get reconciliation matches",
        traceId: req.traceId,
      });
    }
  }
);

router.get(
  "/runs/:runId/workbench",
  requirePermission(Permission.JOBS_READ),
  async (req: AuthRequest, res: Response) => {
    try {
      const runId = paramString(req.params.runId);
      const tenantId = req.tenantId!;
      const gate = await gateIngestionRunForWorkbench(runId, tenantId);
      if (!respondIngestionWorkbenchGate(req, res, gate)) return;

      const limitRaw = parseInt(String(req.query.limit || "100"), 10);
      const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 500) : 100;
      const offsetRaw = parseInt(String(req.query.offset || "0"), 10);
      const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;
      const queue = req.query.queue as string | undefined;

      const runs = await queryWithTenant(
        tenantId,
        `SELECT metadata FROM reconciliation_runs WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
        [runId, tenantId]
      );

      if (runs.length === 0) {
        return res.status(404).json({
          error: "Not Found",
          message: "Reconciliation run not found",
          traceId: req.traceId,
        });
      }

      const runMetadataRaw = (runs[0] as { metadata: unknown }).metadata;
      const runMetadata =
        typeof runMetadataRaw === "string"
          ? (JSON.parse(runMetadataRaw) as Record<string, unknown>)
          : ((runMetadataRaw as Record<string, unknown>) ?? {});

      const rows = await queryWithTenant(
        tenantId,
        `SELECT
        rm.id, rm.run_id, rm.match_type, rm.confidence, rm.match_reason,
        rm.amount_diff, rm.date_diff, rm.reviewed, rm.reviewed_at, rm.reviewed_by, rm.metadata,
        st.id as source_id, st.amount as source_amount, st.currency as source_currency,
        st.date as source_date, st.description as source_description, st.external_id as source_external_id,
        tt.id as target_id, tt.amount as target_amount, tt.currency as target_currency,
        tt.date as target_date, tt.description as target_description, tt.external_id as target_external_id
      FROM reconciliation_matches rm
      JOIN normalized_transactions st ON st.id = rm.source_transaction_id
      LEFT JOIN normalized_transactions tt ON tt.id = rm.target_transaction_id
      WHERE rm.run_id = $1 AND rm.tenant_id = $2
      ORDER BY rm.confidence ASC, st.date DESC
      LIMIT $3 OFFSET $4`,
        [runId, tenantId, limit.toString(), offset.toString()]
      );

      const items = rows
        .map((row) => buildWorkbenchItem(row as never, runMetadata))
        .filter((item) => (queue ? item.queue === queue : true));

      const queueCounts = items.reduce<Record<string, number>>((acc, item) => {
        acc[item.queue] = (acc[item.queue] || 0) + 1;
        return acc;
      }, {});

      return res.json({
        runId,
        queue: queue ?? null,
        summary: {
          totalItems: items.length,
          queueCounts,
        },
        items,
        pagination: { limit, offset, total: items.length },
      });
    } catch (error) {
      logError("Failed to load reconciliation workbench", error, { traceId: req.traceId });
      return res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to load reconciliation workbench",
        traceId: req.traceId,
      });
    }
  }
);

router.get(
  "/runs/:runId/compare/:otherRunId",
  requirePermission(Permission.JOBS_READ),
  async (req: AuthRequest, res: Response) => {
    try {
      const runId = paramString(req.params.runId);
      const otherRunId = paramString(req.params.otherRunId);
      const tenantId = req.tenantId!;

      const gateA = await gateIngestionRunForWorkbench(runId, tenantId);
      if (!respondIngestionWorkbenchGate(req, res, gateA)) return;
      const gateB = await gateIngestionRunForWorkbench(otherRunId, tenantId);
      if (!respondIngestionWorkbenchGate(req, res, gateB)) return;

      const fetchRunItems = async (targetRunId: string) => {
        const runRows = await queryWithTenant(
          tenantId,
          `SELECT metadata FROM reconciliation_runs WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
          [targetRunId, tenantId]
        );
        if (runRows.length === 0) {
          throw new Error(`Run not found: ${targetRunId}`);
        }

        const runMetadataRaw = (runRows[0] as { metadata: unknown }).metadata;
        const runMetadata =
          typeof runMetadataRaw === "string"
            ? (JSON.parse(runMetadataRaw) as Record<string, unknown>)
            : ((runMetadataRaw as Record<string, unknown>) ?? {});

        const rows = await queryWithTenant(
          tenantId,
          `SELECT
          rm.id, rm.run_id, rm.match_type, rm.confidence, rm.match_reason,
          rm.amount_diff, rm.date_diff, rm.reviewed, rm.reviewed_at, rm.reviewed_by, rm.metadata,
          st.id as source_id, st.amount as source_amount, st.currency as source_currency,
          st.date as source_date, st.description as source_description, st.external_id as source_external_id,
          tt.id as target_id, tt.amount as target_amount, tt.currency as target_currency,
          tt.date as target_date, tt.description as target_description, tt.external_id as target_external_id
        FROM reconciliation_matches rm
        JOIN normalized_transactions st ON st.id = rm.source_transaction_id
        LEFT JOIN normalized_transactions tt ON tt.id = rm.target_transaction_id
        WHERE rm.run_id = $1 AND rm.tenant_id = $2`,
          [targetRunId, tenantId]
        );

        return rows.map((row) => buildWorkbenchItem(row as never, runMetadata));
      };

      const fromItems = await fetchRunItems(runId);
      const toItems = await fetchRunItems(otherRunId);
      const comparison = compareWorkbenchRuns(fromItems, toItems, runId, otherRunId);

      return res.json(comparison);
    } catch (error) {
      logError("Failed to compare reconciliation runs", error, { traceId: req.traceId });
      return res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to compare reconciliation runs",
        traceId: req.traceId,
      });
    }
  }
);

router.get(
  "/runs/:runId/workbench/export",
  requirePermission(Permission.REPORTS_EXPORT),
  async (req: AuthRequest, res: Response) => {
    try {
      const runId = paramString(req.params.runId);
      const tenantId = req.tenantId!;
      const gate = await gateIngestionRunForWorkbench(runId, tenantId);
      if (!respondIngestionWorkbenchGate(req, res, gate)) return;

      const runRows = await queryWithTenant(
        tenantId,
        `SELECT metadata FROM reconciliation_runs WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
        [runId, tenantId]
      );

      if (runRows.length === 0) {
        return res.status(404).json({
          error: "Not Found",
          message: "Reconciliation run not found",
          traceId: req.traceId,
        });
      }

      const runMetadataRaw = (runRows[0] as { metadata: unknown }).metadata;
      const runMetadata =
        typeof runMetadataRaw === "string"
          ? (JSON.parse(runMetadataRaw) as Record<string, unknown>)
          : ((runMetadataRaw as Record<string, unknown>) ?? {});
      const rows = await queryWithTenant(
        tenantId,
        `SELECT
        rm.id, rm.run_id, rm.match_type, rm.confidence, rm.match_reason,
        rm.amount_diff, rm.date_diff, rm.reviewed, rm.reviewed_at, rm.reviewed_by, rm.metadata,
        st.id as source_id, st.amount as source_amount, st.currency as source_currency,
        st.date as source_date, st.description as source_description, st.external_id as source_external_id,
        tt.id as target_id, tt.amount as target_amount, tt.currency as target_currency,
        tt.date as target_date, tt.description as target_description, tt.external_id as target_external_id
      FROM reconciliation_matches rm
      JOIN normalized_transactions st ON st.id = rm.source_transaction_id
      LEFT JOIN normalized_transactions tt ON tt.id = rm.target_transaction_id
      WHERE rm.run_id = $1 AND rm.tenant_id = $2
      ORDER BY st.date DESC`,
        [runId, tenantId]
      );

      const items = rows.map((row) => buildWorkbenchItem(row as never, runMetadata));
      return res.json({
        runId,
        exportedAt: new Date().toISOString(),
        schemaVersion: "reconciliation-workbench.v1",
        items,
      });
    } catch (error) {
      logError("Failed to export reconciliation workbench", error, { traceId: req.traceId });
      return res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to export reconciliation workbench",
        traceId: req.traceId,
      });
    }
  }
);

/**
 * PATCH /api/v1/reconciliation/matches/:matchId
 * Update match (e.g., mark as reviewed)
 */
router.patch(
  "/matches/:matchId",
  enforceFreezeState(),
  requirePermission(Permission.JOBS_WRITE),
  async (req: AuthRequest, res: Response) => {
    try {
      const matchId = paramString(req.params.matchId);
      const { reviewed, reviewState } = req.body as {
        reviewed?: boolean;
        reviewState?: ReviewState;
      };
      const tenantId = req.tenantId!;
      const userId = req.userId!;

      const normalizedReviewState: ReviewState =
        reviewState === "reviewed" ||
        reviewState === "approved" ||
        reviewState === "dismissed" ||
        reviewState === "escalated"
          ? reviewState
          : reviewed === true
            ? "reviewed"
            : "pending_review";

      await queryWithTenant(
        tenantId,
        `UPDATE reconciliation_matches SET
        reviewed = $1,
        reviewed_by = $2,
        reviewed_at = NOW(),
        metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{review_state}', to_jsonb($3::text), true),
        updated_at = NOW()
      WHERE id = $4 AND tenant_id = $5`,
        [reviewed === true, userId || "", normalizedReviewState, matchId, tenantId]
      );

      return res.json({
        id: matchId,
        reviewed: reviewed === true,
        reviewState: normalizedReviewState,
        reviewedAt: new Date().toISOString(),
      });
    } catch (error) {
      logError("Failed to update match", error, { traceId: req.traceId });
      return res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to update match",
        traceId: req.traceId,
      });
    }
  }
);

const minorUnitsSchema = z
  .union([z.number().int(), z.string().regex(/^-?\d+$/)])
  .transform((val) => BigInt(val));

const settlementRailEnum = z.enum(["stripe", "paypal", "adyen", "braintree", "checkout", "custom"]);

const crossRailEventKindEnum = z.enum([
  "CAPTURE",
  "REFUND",
  "CHARGEBACK",
  "CHARGEBACK_REVERSAL",
  "RESERVE_HOLD",
  "RESERVE_RELEASE",
]);

const crossRailAnalysisBodySchema = z.object({
  currency: z
    .string()
    .trim()
    .length(3)
    .transform((v) => v.toUpperCase())
    .default("USD"),
  processorEvents: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        tenantId: z.string().min(1).max(128).optional(),
        rail: settlementRailEnum,
        payoutBatchId: z.string().min(1).max(128),
        orderId: z.string().min(1).max(128),
        customerId: z.string().max(128).optional(),
        arn: z.string().max(64).optional(),
        kind: crossRailEventKindEnum,
        grossAmountCents: minorUnitsSchema,
        contractualFeeCents: minorUnitsSchema,
        actualFeeCents: minorUnitsSchema,
        fxSpreadLossCents: minorUnitsSchema.optional(),
        currency: z
          .string()
          .trim()
          .length(3)
          .transform((v) => v.toUpperCase())
          .optional(),
        occurredAt: z.string().min(1).max(64),
      })
    )
    .min(1)
    .max(10_000),
  bankSweeps: z
    .array(
      z.object({
        plaidTransactionId: z.string().min(1).max(128),
        tenantId: z.string().min(1).max(128).optional(),
        rail: settlementRailEnum,
        payoutBatchId: z.string().min(1).max(128),
        achTraceNumber: z.string().max(128).optional(),
        bankDescriptor: z.string().min(1).max(256),
        depositedAmountCents: minorUnitsSchema,
        currency: z
          .string()
          .trim()
          .length(3)
          .transform((v) => v.toUpperCase())
          .optional(),
        settledAt: z.string().min(1).max(64),
      })
    )
    .max(2_000)
    .default([]),
});

/**
 * POST /api/v1/reconciliation/cross-rail
 *
 * Deterministic cross-rail settlement graph & multi-processor arbitrage engine:
 * - Cross-rail double-refund + chargeback arbitrage detection
 * - Plaid netted bank sweep & rolling reserve waterfall decomposition (BigInt minor units)
 * - Neutral multi-rail effective all-in take-rate benchmarking
 * - RFC 6962 Merkle attestation + optional NIST FIPS 204/205 PQC hybrid sealing
 */
router.post(
  "/cross-rail",
  crossRailRateLimiter,
  requirePermission(Permission.REPORTS_READ),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantId;
      if (!tenantId) {
        return res.status(401).json({
          error: "Unauthorized",
          message: "Tenant context required",
          traceId: req.traceId,
        });
      }

      const parsed = crossRailAnalysisBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: "Validation Error",
          message: "Invalid cross-rail settlement graph payload",
          issues: parsed.error.issues.slice(0, 10),
          traceId: req.traceId,
        });
      }

      const { currency, processorEvents, bankSweeps } = parsed.data;

      // Enforce strict tenant isolation: reject any payload referencing another tenant.
      for (const evt of processorEvents) {
        if (evt.tenantId && evt.tenantId !== tenantId) {
          return res.status(403).json({
            error: "Forbidden",
            message: "Tenant mismatch",
            traceId: req.traceId,
          });
        }
      }
      for (const sweep of bankSweeps) {
        if (sweep.tenantId && sweep.tenantId !== tenantId) {
          return res.status(403).json({
            error: "Forbidden",
            message: "Tenant mismatch",
            traceId: req.traceId,
          });
        }
      }

      const scopedEvents: CrossRailProcessorEvent[] = processorEvents.map((evt) => ({
        ...evt,
        tenantId,
        currency: evt.currency ?? currency,
      }));

      const scopedSweeps: PlaidBankSettlementSweep[] = bankSweeps.map((sweep) => ({
        ...sweep,
        tenantId,
        currency: sweep.currency ?? currency,
      }));

      const report = analyzeCrossRailSettlementGraph({
        tenantId,
        currency,
        processorEvents: scopedEvents,
        plaidSweeps: scopedSweeps,
      });

      const serializedReport = {
        schema: "settler.cross-rail-settlement-graph/1.0.0" as const,
        tenantId: report.tenantId,
        currency: report.currency,
        recommendedPrimaryRail: report.recommendedPrimaryRail,
        merkleRootSha256: report.merkleRootSha256,
        summary: {
          totalGrossCapturesCents: report.summary.totalGrossCapturesCents.toString(),
          totalBankDepositedCents: report.summary.totalBankDepositedCents.toString(),
          totalRecoverableLeakageCents: report.summary.totalRecoverableLeakageCents.toString(),
          totalArbitrageExposureCents: report.summary.totalArbitrageExposureCents.toString(),
          netRollingReserveBalanceCents: report.summary.netRollingReserveBalanceCents.toString(),
        },
        waterfalls: report.waterfalls.map((w) => ({
          ...w,
          grossCapturesCents: w.grossCapturesCents.toString(),
          contractualFeesCents: w.contractualFeesCents.toString(),
          feeSlippageCents: w.feeSlippageCents.toString(),
          fxSpreadLossCents: w.fxSpreadLossCents.toString(),
          refundsCents: w.refundsCents.toString(),
          chargebacksCents: w.chargebacksCents.toString(),
          reserveWithheldCents: w.reserveWithheldCents.toString(),
          reserveReleasedCents: w.reserveReleasedCents.toString(),
          expectedBankDepositCents: w.expectedBankDepositCents.toString(),
          actualBankDepositCents: w.actualBankDepositCents.toString(),
          unexplainedVarianceCents: w.unexplainedVarianceCents.toString(),
        })),
        arbitrageAlerts: report.arbitrageAlerts.map((a) => ({
          ...a,
          exposureCents: a.exposureCents.toString(),
        })),
        railBenchmarks: report.railBenchmarks.map((b) => ({
          ...b,
          grossVolumeCents: b.grossVolumeCents.toString(),
          recoverableLeakageCents: b.recoverableLeakageCents.toString(),
        })),
      };

      const digestSha384 = canonicalSha384(serializedReport);
      const keyId = process.env.SETTLER_SIGNING_KEY_ID || "settler-pqc-v1";
      const ed25519Key = process.env.SETTLER_ED25519_SIGNING_KEY_PEM;
      const mlDsaKey = process.env.SETTLER_PQC_SIGNING_KEY_PEM;
      const slhDsaKey = process.env.SETTLER_SLH_DSA_SIGNING_KEY_PEM;

      let signatureSuite = "unsigned";
      let signatureEnvelope: DetachedSignatureEnvelope | undefined;
      let archiveSeal: DetachedSignatureEnvelope | undefined;

      if (ed25519Key && mlDsaKey) {
        signatureEnvelope = signHybrid(
          "proofpack",
          digestSha384,
          {
            classicalPrivateKeyPem: ed25519Key,
            postQuantumPrivateKeyPem: mlDsaKey,
          },
          keyId
        );
        signatureSuite = "hybrid-ed25519-ml-dsa-65";
      } else if (mlDsaKey) {
        signatureEnvelope = signDetachedEnvelope(
          "proofpack",
          digestSha384,
          mlDsaKey,
          keyId,
          "ml-dsa-65"
        );
        signatureSuite = "ml-dsa-65";
      }

      if (slhDsaKey) {
        archiveSeal = signArchiveSeal(digestSha384, slhDsaKey, keyId);
        if (signatureSuite === "unsigned") {
          signatureSuite = "slh-dsa-sha2-128s";
        }
      }

      res.setHeader("X-Settler-Signature-Suite", signatureSuite);
      return res.status(200).json({
        ...serializedReport,
        digestSha384,
        attestation: {
          signatureSuite,
          quantumSafe: signatureSuite !== "unsigned",
          ...(signatureEnvelope ? { signatureEnvelope } : {}),
          ...(archiveSeal ? { archiveSeal } : {}),
        },
      });
    } catch (error) {
      logError("Cross-rail settlement graph analysis failed", error, { traceId: req.traceId });
      return res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to analyze cross-rail settlement graph",
        traceId: req.traceId,
      });
    }
  }
);

export default router;
