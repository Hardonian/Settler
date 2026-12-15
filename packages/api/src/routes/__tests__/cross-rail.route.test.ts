import express from "express";
import request from "supertest";
import reconciliationRouter from "../v1/reconciliation";
import { generateHybridKeyPair, verifyHybrid } from "@settler/proofs";

jest.mock("../../middleware/authorization", () => ({
  requirePermission:
    () =>
    (_req: express.Request, _res: express.Response, next: express.NextFunction): void =>
      next(),
}));

jest.mock("../../middleware/governance", () => ({
  enforceFreezeState:
    () =>
    (_req: express.Request, _res: express.Response, next: express.NextFunction): void =>
      next(),
}));

function buildApp(tenantId = "11111111-1111-4111-8111-111111111111") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { tenantId: string; userId: string }).tenantId = tenantId;
    (req as unknown as { tenantId: string; userId: string }).userId = "user-auditor";
    next();
  });
  app.use("/api/v1/reconciliation", reconciliationRouter);
  return app;
}

describe("POST /api/v1/reconciliation/cross-rail", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("detects cross-rail double-refund + chargeback arbitrage and decomposes Plaid reserve waterfalls", async () => {
    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/reconciliation/cross-rail")
      .send({
        currency: "USD",
        processorEvents: [
          {
            id: "evt_cap_1",
            rail: "stripe",
            payoutBatchId: "po_101",
            orderId: "ord_9001",
            kind: "CAPTURE",
            grossAmountCents: 100000,
            contractualFeeCents: 2200,
            actualFeeCents: 2550,
            fxSpreadLossCents: 450,
            occurredAt: "2026-12-01T10:00:00Z",
          },
          {
            id: "evt_res_1",
            rail: "stripe",
            payoutBatchId: "po_101",
            orderId: "ord_9001",
            kind: "RESERVE_HOLD",
            grossAmountCents: 10000,
            contractualFeeCents: 0,
            actualFeeCents: 0,
            occurredAt: "2026-12-01T10:01:00Z",
          },
          {
            id: "evt_cb_1",
            rail: "stripe",
            payoutBatchId: "po_101",
            orderId: "ord_9001",
            kind: "CHARGEBACK",
            grossAmountCents: 25000,
            contractualFeeCents: 0,
            actualFeeCents: 0,
            occurredAt: "2026-12-01T11:00:00Z",
          },
          {
            id: "evt_ref_2",
            rail: "paypal",
            payoutBatchId: "pp_202",
            orderId: "ord_9001",
            kind: "REFUND",
            grossAmountCents: 25000,
            contractualFeeCents: 0,
            actualFeeCents: 0,
            occurredAt: "2026-12-01T11:05:00Z",
          },
        ],
        bankSweeps: [
          {
            plaidTransactionId: "plaid_tx_101",
            rail: "stripe",
            payoutBatchId: "po_101",
            bankDescriptor: "STRIPE TRANSFER PO_101",
            depositedAmountCents: 62000,
            settledAt: "2026-12-02T09:00:00Z",
          },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body.schema).toBe("settler.cross-rail-settlement-graph/1.0.0");
    expect(res.body.merkleRootSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body.digestSha384).toMatch(/^[0-9a-f]{96}$/);
    expect(res.body.arbitrageAlerts.length).toBeGreaterThanOrEqual(1);
    expect(res.body.arbitrageAlerts[0].alertType).toBe("CROSS_RAIL_DOUBLE_REFUND_CHARGEBACK");
    expect(
      res.body.waterfalls.find((w: { payoutBatchId: string }) => w.payoutBatchId === "po_101")
        .status
    ).toBe("SLIPPAGE_EXPLAINED");
    expect(res.body.summary.netRollingReserveBalanceCents).toBe("10000");
  });

  it("rejects cross-tenant event payloads with 403 Tenant mismatch", async () => {
    const app = buildApp("11111111-1111-4111-8111-111111111111");
    const res = await request(app)
      .post("/api/v1/reconciliation/cross-rail")
      .send({
        currency: "USD",
        processorEvents: [
          {
            id: "evt_foreign",
            tenantId: "22222222-2222-4222-8222-222222222222",
            rail: "stripe",
            payoutBatchId: "po_foreign",
            orderId: "ord_1",
            kind: "CAPTURE",
            grossAmountCents: 5000,
            contractualFeeCents: 100,
            actualFeeCents: 100,
            occurredAt: "2026-12-01T10:00:00Z",
          },
        ],
      });

    expect(res.status).toBe(403);
    expect(res.body.message).toBe("Tenant mismatch");
  });

  it("seals the cross-rail proofpack with live Hybrid Ed25519 + ML-DSA-65 when PQC keys are configured", async () => {
    const hybridKeys = generateHybridKeyPair();
    process.env.SETTLER_ED25519_SIGNING_KEY_PEM = hybridKeys.classical.privateKeyPem;
    process.env.SETTLER_PQC_SIGNING_KEY_PEM = hybridKeys.postQuantum.privateKeyPem;
    process.env.SETTLER_SIGNING_KEY_ID = "settler-cross-rail-pqc-test";

    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/reconciliation/cross-rail")
      .send({
        currency: "USD",
        processorEvents: [
          {
            id: "evt_1",
            rail: "adyen",
            payoutBatchId: "ady_1",
            orderId: "ord_1",
            kind: "CAPTURE",
            grossAmountCents: 50000,
            contractualFeeCents: 900,
            actualFeeCents: 900,
            occurredAt: "2026-12-01T10:00:00Z",
          },
        ],
        bankSweeps: [
          {
            plaidTransactionId: "plaid_ady_1",
            rail: "adyen",
            payoutBatchId: "ady_1",
            bankDescriptor: "ADYEN PAYOUT ADY_1",
            depositedAmountCents: 49100,
            settledAt: "2026-12-02T09:00:00Z",
          },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.headers["x-settler-signature-suite"]).toBe("hybrid-ed25519-ml-dsa-65");
    expect(res.body.attestation.quantumSafe).toBe(true);
    expect(res.body.attestation.signatureEnvelope).toBeDefined();

    const verified = verifyHybrid(
      "proofpack",
      res.body.digestSha384,
      {
        classicalPublicKeyPem: hybridKeys.classical.publicKeyPem,
        postQuantumPublicKeyPem: hybridKeys.postQuantum.publicKeyPem,
      },
      res.body.attestation.signatureEnvelope
    );
    expect(verified.valid).toBe(true);
    expect(verified.classicalValid).toBe(true);
    expect(verified.postQuantumValid).toBe(true);
  });
});
