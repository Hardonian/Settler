import type { ExceptionArchetypePrediction } from "@settler/reconciliation-core";
import { z, type ZodType } from "zod";
import { predictExceptionArchetype } from "./exception-intelligence-adapter";

export const EXCEPTION_MODEL_CONTRACT_VERSION = "1.1.0";
export const DEFAULT_EXCEPTION_MODEL_TIMEOUT_MS = 1000;
export const DEFAULT_EXCEPTION_MODEL_MAX_BATCH_SIZE = 500;
export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 5;
export const DEFAULT_CIRCUIT_RESET_TIMEOUT_MS = 15_000;

export const MatchStatusSchema = z.enum([
  "matched",
  "mismatched",
  "source_orphan",
  "target_orphan",
  "unclassified",
]);

export const ExceptionCategorySchema = z.enum([
  "amount",
  "timing",
  "missing",
  "duplicate",
  "classification",
  "match",
]);

export const ExceptionArchetypeCodeSchema = z.enum([
  "MATCHED",
  "AMOUNT_MISMATCH",
  "DATE_DRIFT",
  "DUPLICATE",
  "CONFLICT",
  "MISSING_IN_TARGET",
  "MISSING_IN_SOURCE",
  "LOW_CONFIDENCE",
  "UNCLASSIFIED",
]);

export const SeverityLevelSchema = z.enum(["low", "medium", "high", "critical"]);

export const DecisionModeSchema = z.enum(["shadow", "advisory"]);

export const PredictionResponseSchema = z.object({
  contract_version: z.string().default(EXCEPTION_MODEL_CONTRACT_VERSION),
  match_status: MatchStatusSchema,
  is_exception: z.boolean(),
  archetype_code: ExceptionArchetypeCodeSchema,
  archetype_label: z.string(),
  archetype_category: ExceptionCategorySchema,
  exception_probability: z.number().min(0).max(1),
  score_calibrated: z.boolean(),
  confidence: z.number().min(0).max(1),
  uncertainty: z.number().min(0).max(1),
  abstained: z.boolean(),
  decision_mode: DecisionModeSchema,
  severity: SeverityLevelSchema,
  typical_resolution_code: z.string(),
  resolution_taxonomy: z.array(z.string()),
  reason_codes: z.array(z.string()).default([]),
  features_used: z.number().int().nonnegative(),
  feature_schema_version: z.string().default("1.0.0"),
  model_version: z.string(),
  model_name: z.string(),
  fallback_active: z.boolean(),
  data_provenance: z.string(),
  trace_id: z.string(),
  created_at: z.string(),
});

export const BatchPredictionResponseSchema = z.object({
  tenant_id: z.string(),
  predictions: z.array(PredictionResponseSchema),
  count: z.number().int().nonnegative(),
  latency_ms: z.number().nonnegative(),
});

export const ServiceHealthResponseSchema = z.object({
  status: z.string(),
  service: z.string(),
  version: z.string(),
  contract_version: z.string().optional(),
  feature_schema_version: z.string().optional(),
  active_model_version: z.string(),
  device: z.string(),
  device_name: z.string().nullable().optional(),
  fallback_enabled: z.boolean(),
  neural_model_loaded: z.boolean(),
  decision_mode: z.string().optional(),
  abstention_threshold: z.number().optional(),
  data_provenance: z.string(),
});

export const FeedbackAckResponseSchema = z.object({
  status: z.string(),
  tenant_id: z.string(),
  exception_id: z.string(),
  actual_resolution: z.string(),
});

export const FeedbackMetricsResponseSchema = z.object({
  tenant_id: z.string(),
  total_adjudications: z.number().int().nonnegative(),
  override_count: z.number().int().nonnegative().optional(),
  override_rate: z.number().min(0).max(1),
  archetype_override_count: z.number().int().nonnegative().optional(),
  archetype_override_rate: z.number().min(0).max(1).optional(),
  avg_duration_ms: z.number().nonnegative(),
  resolutions_by_code: z.record(z.string(), z.number()).optional(),
});

export const FeatureAttributionSchema = z.object({
  feature: z.string(),
  value: z.number(),
  impact: z.number(),
  direction: z.enum(["increases_exception_risk", "supports_match"]),
});

export const ExplanationResponseSchema = z.object({
  trace_id: z.string(),
  decision_threshold: z.number().min(0).max(1),
  prediction: PredictionResponseSchema,
  top_attributions: z.array(FeatureAttributionSchema),
});

export type MatchStatus = z.infer<typeof MatchStatusSchema>;
export type ExceptionCategory = z.infer<typeof ExceptionCategorySchema>;
export type ExceptionArchetypeCode = z.infer<typeof ExceptionArchetypeCodeSchema>;
export type SeverityLevel = z.infer<typeof SeverityLevelSchema>;
export type DecisionMode = z.infer<typeof DecisionModeSchema>;
export type PredictionResponse = z.infer<typeof PredictionResponseSchema>;
export type BatchPredictionResponse = z.infer<typeof BatchPredictionResponseSchema>;
export type ServiceHealthResponse = z.infer<typeof ServiceHealthResponseSchema>;
export type FeedbackAckResponse = z.infer<typeof FeedbackAckResponseSchema>;
export type FeedbackMetricsResponse = z.infer<typeof FeedbackMetricsResponseSchema>;
export type FeatureAttribution = z.infer<typeof FeatureAttributionSchema>;
export type ExplanationResponse = z.infer<typeof ExplanationResponseSchema>;

export interface TransactionValues {
  external_id?: string | null;
  amount?: number | null;
  date?: string | null;
  currency?: string | null;
  description?: string | null;
  [key: string]: unknown;
}

export interface ExceptionFeatureRecord {
  tenant_id: string;
  source_record_id?: string | null;
  target_record_id?: string | null;
  source_values?: TransactionValues | null;
  target_values?: TransactionValues | null;
  match_type?: string | null;
  amount_diff?: number | null;
  date_diff_days?: number | null;
  match_reason?: string | null;
  metadata?: Record<string, unknown>;
}

export interface BatchFeatureRequest {
  tenant_id: string;
  records: ExceptionFeatureRecord[];
}

export interface AdjudicationFeedbackRecord {
  tenant_id: string;
  exception_id: string;
  prediction_trace_id?: string | null;
  model_version?: string | null;
  predicted_archetype: ExceptionArchetypeCode;
  resolved_archetype?: ExceptionArchetypeCode | null;
  predicted_is_exception?: boolean | null;
  actual_resolution: "matched" | "manual" | "ignored" | "duplicate" | "escalated";
  resolution_code: string;
  resolution_reason?: string | null;
  adjudicator_id: string;
  adjudicator_type?: "operator" | "supervisor" | "system" | "automated_rule";
  adjudication_type?: "initial" | "re_adjudication" | "escalated_review" | "auto_resolved";
  duration_ms?: number | null;
  outcome?: "resolved" | "escalated" | "reopened" | "confirmed_dismissed";
  source_values?: TransactionValues | null;
  target_values?: TransactionValues | null;
  created_at?: string;
}

export interface PredictExceptionWithModelArgs {
  tenantId: string;
  matchType: string;
  amountDiff?: number | null;
  dateDiff?: number | null;
  confidence?: number | null;
  hasTargetTransaction: boolean;
  matchReason?: string | null;
  sourceRecordId?: string | null;
  targetRecordId?: string | null;
  sourceValues?: TransactionValues | null;
  targetValues?: TransactionValues | null;
  metadata?: Record<string, unknown>;
}

export type PredictBatchItemArgs = Omit<PredictExceptionWithModelArgs, "tenantId"> & {
  tenantId?: string;
};

export interface ExceptionModelPrediction extends ExceptionArchetypePrediction {
  isMlPredicted: boolean;
  fallbackActive: boolean;
  fallbackReason?: string;
  exceptionProbability?: number;
  scoreCalibrated?: boolean;
  calibratedScore?: number;
  uncertainty?: number;
  abstained?: boolean;
  decisionMode?: DecisionMode;
  modelVersion?: string;
  modelName?: string;
  reasonCodes?: string[];
  traceId?: string;
  dataProvenance?: string;
}

export interface FeedbackSubmissionResult extends FeedbackAckResponse {
  fallbackActive: boolean;
  error?: string;
}

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  resetTimeoutMs?: number;
}

export class CircuitOpenError extends Error {
  constructor(message = "Exception model circuit breaker is OPEN. Fast-failing.") {
    super(message);
    this.name = "CircuitOpenError";
  }
}

export class ExceptionModelCircuitBreaker {
  private state: CircuitState = "CLOSED";
  private failureCount = 0;
  private lastFailureTime = 0;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD;
    this.resetTimeoutMs = options.resetTimeoutMs ?? DEFAULT_CIRCUIT_RESET_TIMEOUT_MS;
  }

  getState(): CircuitState {
    if (this.state === "OPEN" && Date.now() - this.lastFailureTime >= this.resetTimeoutMs) {
      this.state = "HALF_OPEN";
    }
    return this.state;
  }

  getFailureCount(): number {
    return this.failureCount;
  }

  async execute<T>(action: () => Promise<T>): Promise<T> {
    if (this.getState() === "OPEN") {
      throw new CircuitOpenError();
    }

    try {
      const result = await action();
      this.onSuccess();
      return result;
    } catch (error) {
      this.onFailure();
      throw error;
    }
  }

  private onSuccess(): void {
    this.failureCount = 0;
    this.state = "CLOSED";
  }

  private onFailure(): void {
    this.failureCount += 1;
    this.lastFailureTime = Date.now();
    if (this.failureCount >= this.failureThreshold || this.state === "HALF_OPEN") {
      this.state = "OPEN";
    }
  }

  reset(): void {
    this.failureCount = 0;
    this.lastFailureTime = 0;
    this.state = "CLOSED";
  }
}

export interface ExceptionModelClientConfig {
  baseUrl?: string;
  timeoutMs?: number;
  apiKey?: string;
  maxIdempotentRetries?: number;
  circuitBreaker?: ExceptionModelCircuitBreaker;
  fetchFn?: typeof fetch;
}

export interface ExceptionModelCallOptions {
  client?: ExceptionModelClient;
}

const RETRYABLE_HTTP_STATUS = new Set([502, 503, 504]);

function resolveEnvTimeoutMs(): number {
  const raw = process.env.SETTLER_EXCEPTION_MODEL_TIMEOUT_MS;
  if (!raw) return DEFAULT_EXCEPTION_MODEL_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_EXCEPTION_MODEL_TIMEOUT_MS;
}

function normalizeBaseUrl(rawUrl: string | undefined): string {
  return (rawUrl ?? "").trim().replace(/\/+$/, "");
}

function requireTenantId(tenantId: string | undefined, label = "tenant_id"): string {
  const normalized = tenantId?.trim() ?? "";
  if (!normalized) {
    throw new Error(`${label} is required and cannot be empty`);
  }
  return normalized;
}

export class ExceptionModelClient {
  public readonly baseUrl: string;
  public readonly timeoutMs: number;
  private readonly apiKey?: string;
  private readonly maxIdempotentRetries: number;
  public readonly circuitBreaker: ExceptionModelCircuitBreaker;
  private readonly fetchFn: typeof fetch;

  constructor(config: ExceptionModelClientConfig = {}) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? process.env.SETTLER_EXCEPTION_MODEL_URL);
    this.timeoutMs =
      config.timeoutMs !== undefined && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
        ? config.timeoutMs
        : resolveEnvTimeoutMs();
    const resolvedKey =
      config.apiKey ??
      process.env.SETTLER_EXCEPTION_MODEL_API_KEY ??
      process.env.SETTLER_MODEL_API_KEY;
    this.apiKey = resolvedKey?.trim() ? resolvedKey.trim() : undefined;
    this.maxIdempotentRetries = config.maxIdempotentRetries ?? 2;
    this.circuitBreaker =
      config.circuitBreaker ??
      new ExceptionModelCircuitBreaker({
        failureThreshold: DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
        resetTimeoutMs: DEFAULT_CIRCUIT_RESET_TIMEOUT_MS,
      });
    this.fetchFn = config.fetchFn ?? globalThis.fetch;
  }

  get isConfigured(): boolean {
    return this.baseUrl.length > 0;
  }

  private getHeaders(tenantId?: string): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (this.apiKey) {
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }
    if (tenantId) {
      headers["X-Settler-Tenant-ID"] = tenantId;
    }
    return headers;
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number
  ): Promise<Response> {
    const controller = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        controller.abort();
        reject(new Error(`Exception model request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timeoutHandle.unref?.();
    });

    try {
      return await Promise.race([
        this.fetchFn(url, {
          ...init,
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private async request<T>(
    path: string,
    options: {
      method: "GET" | "POST";
      body?: unknown;
      timeoutMs?: number;
      retryIdempotent?: boolean;
      tenantId?: string;
    },
    schema: ZodType<T>
  ): Promise<T> {
    if (!this.isConfigured) {
      throw new Error("SETTLER_EXCEPTION_MODEL_URL is not configured");
    }

    const timeout = options.timeoutMs ?? this.timeoutMs;
    const retries =
      options.retryIdempotent && options.method === "GET" ? this.maxIdempotentRetries : 0;

    return this.circuitBreaker.execute(async () => {
      let lastError: unknown;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const res = await this.fetchWithTimeout(
            `${this.baseUrl}${path}`,
            {
              method: options.method,
              headers: this.getHeaders(options.tenantId),
              body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
            },
            timeout
          );

          if (!res.ok) {
            const errText = await res.text().catch(() => "");
            const err = new Error(
              `Request ${options.method} ${path} failed [HTTP ${res.status}]: ${errText}`
            );
            if (attempt < retries && RETRYABLE_HTTP_STATUS.has(res.status)) {
              lastError = err;
              await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
              continue;
            }
            throw err;
          }

          const json = await res.json();
          return schema.parse(json);
        } catch (err) {
          lastError = err;
          if (attempt >= retries || options.method !== "GET" || String(err).includes("[HTTP 4")) {
            throw err;
          }
          await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
        }
      }
      throw lastError;
    });
  }

  async health(): Promise<ServiceHealthResponse> {
    return this.request(
      "/health",
      { method: "GET", retryIdempotent: true },
      ServiceHealthResponseSchema
    );
  }

  async predict(record: ExceptionFeatureRecord): Promise<PredictionResponse> {
    const tenantId = requireTenantId(record.tenant_id);
    return this.request(
      "/predict",
      { method: "POST", body: { ...record, tenant_id: tenantId }, tenantId },
      PredictionResponseSchema
    );
  }

  async predictBatch(batch: BatchFeatureRequest): Promise<BatchPredictionResponse> {
    const tenantId = requireTenantId(batch.tenant_id, "batch tenant_id");
    return this.request(
      "/predict/batch",
      {
        method: "POST",
        body: { ...batch, tenant_id: tenantId },
        timeoutMs: this.timeoutMs * 2,
        tenantId,
      },
      BatchPredictionResponseSchema
    );
  }

  async explainPrediction(record: ExceptionFeatureRecord, topK = 5): Promise<ExplanationResponse> {
    const tenantId = requireTenantId(record.tenant_id);
    return this.request(
      `/predict/explain?top_k=${encodeURIComponent(String(topK))}`,
      {
        method: "POST",
        body: { ...record, tenant_id: tenantId },
        timeoutMs: this.timeoutMs * 2,
        tenantId,
      },
      ExplanationResponseSchema
    );
  }

  async submitFeedback(feedback: AdjudicationFeedbackRecord): Promise<FeedbackAckResponse> {
    const tenantId = requireTenantId(feedback.tenant_id, "feedback tenant_id");
    return this.request(
      "/feedback",
      { method: "POST", body: { ...feedback, tenant_id: tenantId }, tenantId },
      FeedbackAckResponseSchema
    );
  }

  async getFeedbackMetrics(tenantIdInput: string): Promise<FeedbackMetricsResponse> {
    const tenantId = requireTenantId(tenantIdInput, "tenantId");
    return this.request(
      `/feedback/metrics?tenant_id=${encodeURIComponent(tenantId)}`,
      { method: "GET", retryIdempotent: true, tenantId },
      FeedbackMetricsResponseSchema
    );
  }
}

let cachedDefaultClient: ExceptionModelClient | null = null;
let cachedEnvKey = "";

export function getDefaultExceptionModelClient(): ExceptionModelClient {
  const baseUrl = normalizeBaseUrl(process.env.SETTLER_EXCEPTION_MODEL_URL);
  const apiKey = (
    process.env.SETTLER_EXCEPTION_MODEL_API_KEY ??
    process.env.SETTLER_MODEL_API_KEY ??
    ""
  ).trim();
  const timeoutMs = resolveEnvTimeoutMs();
  const envKey = `${baseUrl}|${apiKey}|${timeoutMs}`;

  if (!cachedDefaultClient || cachedEnvKey !== envKey) {
    cachedDefaultClient = new ExceptionModelClient({
      baseUrl,
      apiKey: apiKey || undefined,
      timeoutMs,
    });
    cachedEnvKey = envKey;
  }

  return cachedDefaultClient;
}

export function resetDefaultExceptionModelClient(): void {
  cachedDefaultClient = null;
  cachedEnvKey = "";
}

function toFeatureRecord(args: PredictExceptionWithModelArgs): ExceptionFeatureRecord {
  return {
    tenant_id: args.tenantId,
    source_record_id: args.sourceRecordId ?? null,
    target_record_id: args.targetRecordId ?? null,
    source_values: args.sourceValues ?? (args.amountDiff != null ? { amount: 100.0 } : {}),
    target_values:
      args.targetValues ??
      (args.hasTargetTransaction
        ? { amount: args.amountDiff != null ? 100.0 + args.amountDiff : 100.0 }
        : {}),
    match_type: args.matchType,
    amount_diff: args.amountDiff ?? null,
    date_diff_days: args.dateDiff ?? null,
    match_reason: args.matchReason ?? null,
    metadata: args.metadata ?? {},
  };
}

function buildDeterministicFallback(
  args: Omit<PredictExceptionWithModelArgs, "tenantId">,
  fallbackReason: string
): ExceptionModelPrediction {
  const base = predictExceptionArchetype({
    matchType: args.matchType,
    amountDiff: args.amountDiff ?? null,
    dateDiff: args.dateDiff ?? null,
    confidence: args.confidence ?? null,
    hasTargetTransaction: args.hasTargetTransaction,
    matchReason: args.matchReason ?? null,
  });

  return {
    ...base,
    matchFeatures: {
      ...base.matchFeatures,
      fallback_active: true,
      fallback_reason: fallbackReason,
    },
    isMlPredicted: false,
    fallbackActive: true,
    fallbackReason,
    scoreCalibrated: false,
    uncertainty: Math.max(0, 1 - base.confidence),
    abstained: base.confidence < 0.6,
    decisionMode: "shadow",
  };
}

function mapMlPrediction(
  args: Omit<PredictExceptionWithModelArgs, "tenantId">,
  mlResponse: PredictionResponse
): ExceptionModelPrediction {
  const matchFeatures: Record<string, unknown> = {
    ml_predicted: true,
    model_version: mlResponse.model_version,
    model_name: mlResponse.model_name,
    exception_probability: mlResponse.exception_probability,
    score_calibrated: mlResponse.score_calibrated,
    confidence: mlResponse.confidence,
    uncertainty: mlResponse.uncertainty,
    abstained: mlResponse.abstained,
    decision_mode: mlResponse.decision_mode,
    reason_codes: mlResponse.reason_codes,
    trace_id: mlResponse.trace_id,
    data_provenance: mlResponse.data_provenance,
  };

  if (args.amountDiff != null) {
    matchFeatures.amountDiff = Number(args.amountDiff);
  }
  if (args.dateDiff != null) {
    matchFeatures.dateDiff = args.dateDiff;
  }

  return {
    code: mlResponse.archetype_code,
    label: mlResponse.archetype_label,
    category: mlResponse.archetype_category,
    confidence: mlResponse.confidence,
    severityDefault: mlResponse.severity,
    matchFeatures,
    typicalResolutionCode: mlResponse.typical_resolution_code,
    resolutionTaxonomy: mlResponse.resolution_taxonomy,
    isMlPredicted: true,
    fallbackActive: mlResponse.fallback_active,
    exceptionProbability: mlResponse.exception_probability,
    scoreCalibrated: mlResponse.score_calibrated,
    calibratedScore: mlResponse.score_calibrated ? mlResponse.exception_probability : undefined,
    uncertainty: mlResponse.uncertainty,
    abstained: mlResponse.abstained,
    decisionMode: mlResponse.decision_mode,
    modelVersion: mlResponse.model_version,
    modelName: mlResponse.model_name,
    reasonCodes: mlResponse.reason_codes,
    traceId: mlResponse.trace_id,
    dataProvenance: mlResponse.data_provenance,
  };
}

export async function predictExceptionArchetypeWithModel(
  args: PredictExceptionWithModelArgs,
  options: ExceptionModelCallOptions = {}
): Promise<ExceptionModelPrediction> {
  const client = options.client ?? getDefaultExceptionModelClient();
  if (!client.isConfigured) {
    return buildDeterministicFallback(args, "model_url_unset");
  }

  try {
    const mlResponse = await client.predict(toFeatureRecord(args));
    return mapMlPrediction(args, mlResponse);
  } catch (error) {
    const reason =
      error instanceof CircuitOpenError ? "circuit_open" : "service_unavailable_or_timeout";
    return buildDeterministicFallback(args, reason);
  }
}

function resolveEnvMaxBatchSize(): number {
  const raw = process.env.SETTLER_MAX_BATCH_SIZE;
  if (!raw) return DEFAULT_EXCEPTION_MODEL_MAX_BATCH_SIZE;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_EXCEPTION_MODEL_MAX_BATCH_SIZE;
}

export async function predictBatchWithModel(
  tenantId: string,
  items: PredictBatchItemArgs[],
  options: ExceptionModelCallOptions = {}
): Promise<ExceptionModelPrediction[]> {
  if (items.length === 0) {
    return [];
  }

  const client = options.client ?? getDefaultExceptionModelClient();
  if (!client.isConfigured) {
    return items.map((item) => buildDeterministicFallback(item, "model_url_unset"));
  }

  const maxBatchSize = resolveEnvMaxBatchSize();
  const normalizedTenantId = (() => {
    try {
      return requireTenantId(tenantId);
    } catch {
      return null;
    }
  })();

  if (!normalizedTenantId) {
    return items.map((item) =>
      buildDeterministicFallback(item, "batch_service_unavailable_or_timeout")
    );
  }

  const results: ExceptionModelPrediction[] = [];
  for (let start = 0; start < items.length; start += maxBatchSize) {
    const chunk = items.slice(start, start + maxBatchSize);
    try {
      const batchRes = await client.predictBatch({
        tenant_id: normalizedTenantId,
        records: chunk.map((item) => toFeatureRecord({ ...item, tenantId: normalizedTenantId })),
      });

      chunk.forEach((item, idx) => {
        const prediction = batchRes.predictions[idx];
        if (!prediction) {
          results.push(buildDeterministicFallback(item, "missing_batch_prediction"));
        } else {
          results.push(mapMlPrediction(item, prediction));
        }
      });
    } catch (error) {
      const reason =
        error instanceof CircuitOpenError ? "circuit_open" : "batch_service_unavailable_or_timeout";
      chunk.forEach((item) => {
        results.push(buildDeterministicFallback(item, reason));
      });
    }
  }

  return results;
}

export async function explainExceptionWithModel(
  args: PredictExceptionWithModelArgs,
  topK = 5,
  options: ExceptionModelCallOptions = {}
): Promise<ExplanationResponse | null> {
  const client = options.client ?? getDefaultExceptionModelClient();
  if (!client.isConfigured) {
    return null;
  }

  try {
    return await client.explainPrediction(toFeatureRecord(args), topK);
  } catch {
    return null;
  }
}

export async function submitExceptionFeedback(
  feedback: AdjudicationFeedbackRecord,
  options: ExceptionModelCallOptions = {}
): Promise<FeedbackSubmissionResult> {
  const client = options.client ?? getDefaultExceptionModelClient();
  if (!client.isConfigured) {
    return {
      status: "skipped_unconfigured",
      tenant_id: feedback.tenant_id,
      exception_id: feedback.exception_id,
      actual_resolution: feedback.actual_resolution,
      fallbackActive: true,
    };
  }

  try {
    const ack = await client.submitFeedback(feedback);
    return {
      ...ack,
      fallbackActive: false,
    };
  } catch (error) {
    return {
      status: "degraded",
      tenant_id: feedback.tenant_id,
      exception_id: feedback.exception_id,
      actual_resolution: feedback.actual_resolution,
      fallbackActive: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
