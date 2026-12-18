import {
  ExceptionModelCircuitBreaker,
  ExceptionModelClient,
  explainExceptionWithModel,
  predictBatchWithModel,
  predictExceptionArchetypeWithModel,
  resetDefaultExceptionModelClient,
  submitExceptionFeedback,
} from "../exception-intelligence-adapter";

function buildMockPredictionResponse(overrides: Record<string, unknown> = {}) {
  return {
    contract_version: "1.1.0",
    match_status: "mismatched",
    is_exception: true,
    archetype_code: "AMOUNT_MISMATCH",
    archetype_label: "Amount Mismatch",
    archetype_category: "amount",
    exception_probability: 0.92,
    score_calibrated: true,
    confidence: 0.92,
    uncertainty: 0.16,
    abstained: false,
    decision_mode: "shadow",
    severity: "high",
    typical_resolution_code: "AMOUNT_VARIANCE_ACCEPTED",
    resolution_taxonomy: ["AMOUNT_VARIANCE_ACCEPTED", "MANUAL_REVIEW_CONFIRMED"],
    reason_codes: ["AMOUNT_VARIANCE_EXCEEDS_TOLERANCE"],
    features_used: 24,
    feature_schema_version: "1.0.0",
    model_version: "bijepa-v1.1.0",
    model_name: "eb_bijepa",
    fallback_active: false,
    data_provenance: "synthetic",
    trace_id: "trc_contract_110",
    created_at: "2026-12-05T00:00:00Z",
    ...overrides,
  };
}

describe("exception-model-client (Contract v1.1.0)", () => {
  const originalUrl = process.env.SETTLER_EXCEPTION_MODEL_URL;
  const originalApiKey = process.env.SETTLER_EXCEPTION_MODEL_API_KEY;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    delete process.env.SETTLER_EXCEPTION_MODEL_URL;
    delete process.env.SETTLER_EXCEPTION_MODEL_API_KEY;
    resetDefaultExceptionModelClient();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalUrl !== undefined) {
      process.env.SETTLER_EXCEPTION_MODEL_URL = originalUrl;
    } else {
      delete process.env.SETTLER_EXCEPTION_MODEL_URL;
    }
    if (originalApiKey !== undefined) {
      process.env.SETTLER_EXCEPTION_MODEL_API_KEY = originalApiKey;
    } else {
      delete process.env.SETTLER_EXCEPTION_MODEL_API_KEY;
    }
    globalThis.fetch = originalFetch;
    resetDefaultExceptionModelClient();
  });

  describe("(a) deterministic fallback when URL unset or HTTP 503", () => {
    it("falls back deterministically without calling fetch when SETTLER_EXCEPTION_MODEL_URL is unset", async () => {
      const fetchMock = jest.fn();
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const single = await predictExceptionArchetypeWithModel({
        tenantId: "tenant-unset-1",
        matchType: "unmatched",
        amountDiff: 150,
        hasTargetTransaction: true,
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(single.code).toBe("AMOUNT_MISMATCH");
      expect(single.category).toBe("amount");
      expect(single.isMlPredicted).toBe(false);
      expect(single.fallbackActive).toBe(true);
      expect(single.fallbackReason).toBe("model_url_unset");
      expect(single.matchFeatures.fallback_reason).toBe("model_url_unset");

      const batch = await predictBatchWithModel("tenant-unset-1", [
        { matchType: "unmatched", dateDiff: 5, hasTargetTransaction: true },
        { matchType: "unmatched", hasTargetTransaction: false },
      ]);
      expect(batch).toHaveLength(2);
      expect(batch[0]?.code).toBe("DATE_DRIFT");
      expect(batch[0]?.fallbackActive).toBe(true);
      expect(batch[1]?.code).toBe("MISSING_IN_TARGET");
      expect(batch[1]?.fallbackActive).toBe(true);

      const explanation = await explainExceptionWithModel({
        tenantId: "tenant-unset-1",
        matchType: "unmatched",
        amountDiff: 150,
        hasTargetTransaction: true,
      });
      expect(explanation).toBeNull();

      const feedbackAck = await submitExceptionFeedback({
        tenant_id: "tenant-unset-1",
        exception_id: "exc-1",
        predicted_archetype: "AMOUNT_MISMATCH",
        actual_resolution: "manual",
        resolution_code: "AMOUNT_VARIANCE_ACCEPTED",
        adjudicator_id: "op-1",
      });
      expect(feedbackAck.status).toBe("skipped_unconfigured");
      expect(feedbackAck.fallbackActive).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("falls back deterministically on HTTP 503 service unavailable", async () => {
      process.env.SETTLER_EXCEPTION_MODEL_URL = "https://model.internal.settler.dev";
      process.env.SETTLER_EXCEPTION_MODEL_API_KEY = "secret-model-key";

      const fetchMock = jest.fn(async () => new Response("Service Unavailable", { status: 503 }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const result = await predictExceptionArchetypeWithModel({
        tenantId: "tenant-503",
        matchType: "unmatched",
        amountDiff: 25,
        hasTargetTransaction: true,
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.code).toBe("AMOUNT_MISMATCH");
      expect(result.isMlPredicted).toBe(false);
      expect(result.fallbackActive).toBe(true);
      expect(result.fallbackReason).toBe("service_unavailable_or_timeout");

      const feedbackAck = await submitExceptionFeedback({
        tenant_id: "tenant-503",
        exception_id: "exc-503",
        predicted_archetype: "AMOUNT_MISMATCH",
        actual_resolution: "manual",
        resolution_code: "AMOUNT_VARIANCE_ACCEPTED",
        adjudicator_id: "op-1",
      });
      expect(feedbackAck.status).toBe("degraded");
      expect(feedbackAck.fallbackActive).toBe(true);
      expect(feedbackAck.error).toContain("HTTP 503");
    });
  });

  describe("(b) ML prediction and X-Settler-Tenant-ID + Bearer header forwarding", () => {
    it("forwards X-Settler-Tenant-ID and Authorization Bearer headers for predict, batch, explain, and feedback", async () => {
      process.env.SETTLER_EXCEPTION_MODEL_URL = "https://model.internal.settler.dev/";
      process.env.SETTLER_EXCEPTION_MODEL_API_KEY = "settler-api-key-123";

      const calls: Array<{ url: string; headers: Record<string, string>; method: string }> = [];

      const fetchMock = jest.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({ url, headers, method: init?.method ?? "GET" });

        if (url.endsWith("/predict")) {
          return new Response(JSON.stringify(buildMockPredictionResponse()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/predict/batch")) {
          return new Response(
            JSON.stringify({
              tenant_id: "tenant-ml-42",
              predictions: [
                buildMockPredictionResponse({ trace_id: "trc_b1" }),
                buildMockPredictionResponse({
                  archetype_code: "DATE_DRIFT",
                  archetype_label: "Date Drift",
                  archetype_category: "timing",
                  typical_resolution_code: "TIMING_DIFFERENCE_ACCEPTED",
                  trace_id: "trc_b2",
                }),
              ],
              count: 2,
              latency_ms: 14.2,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes("/predict/explain")) {
          return new Response(
            JSON.stringify({
              trace_id: "trc_exp_42",
              decision_threshold: 0.55,
              prediction: buildMockPredictionResponse({ trace_id: "trc_exp_42" }),
              top_attributions: [
                {
                  feature: "amount_diff",
                  value: 150,
                  impact: 0.64,
                  direction: "increases_exception_risk",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.endsWith("/feedback")) {
          return new Response(
            JSON.stringify({
              status: "recorded",
              tenant_id: "tenant-ml-42",
              exception_id: "exc-99",
              actual_resolution: "manual",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("Not Found", { status: 404 });
      });

      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const single = await predictExceptionArchetypeWithModel({
        tenantId: "tenant-ml-42",
        matchType: "unmatched",
        amountDiff: 150,
        hasTargetTransaction: true,
      });

      expect(single.isMlPredicted).toBe(true);
      expect(single.fallbackActive).toBe(false);
      expect(single.code).toBe("AMOUNT_MISMATCH");
      expect(single.confidence).toBe(0.92);
      expect(single.calibratedScore).toBe(0.92);
      expect(single.modelVersion).toBe("bijepa-v1.1.0");
      expect(single.traceId).toBe("trc_contract_110");

      const batch = await predictBatchWithModel("tenant-ml-42", [
        { matchType: "unmatched", amountDiff: 150, hasTargetTransaction: true },
        { matchType: "unmatched", dateDiff: 4, hasTargetTransaction: true },
      ]);
      expect(batch).toHaveLength(2);
      expect(batch[0]?.traceId).toBe("trc_b1");
      expect(batch[1]?.code).toBe("DATE_DRIFT");
      expect(batch[1]?.traceId).toBe("trc_b2");

      const explanation = await explainExceptionWithModel(
        {
          tenantId: "tenant-ml-42",
          matchType: "unmatched",
          amountDiff: 150,
          hasTargetTransaction: true,
        },
        3
      );
      expect(explanation).not.toBeNull();
      expect(explanation?.trace_id).toBe("trc_exp_42");
      expect(explanation?.top_attributions[0]?.feature).toBe("amount_diff");

      const feedbackAck = await submitExceptionFeedback({
        tenant_id: "tenant-ml-42",
        exception_id: "exc-99",
        prediction_trace_id: "trc_contract_110",
        predicted_archetype: "AMOUNT_MISMATCH",
        actual_resolution: "manual",
        resolution_code: "AMOUNT_VARIANCE_ACCEPTED",
        adjudicator_id: "reviewer-7",
      });
      expect(feedbackAck.status).toBe("recorded");
      expect(feedbackAck.fallbackActive).toBe(false);

      expect(calls).toHaveLength(4);
      expect(calls.map((c) => c.url)).toEqual([
        "https://model.internal.settler.dev/predict",
        "https://model.internal.settler.dev/predict/batch",
        "https://model.internal.settler.dev/predict/explain?top_k=3",
        "https://model.internal.settler.dev/feedback",
      ]);

      for (const call of calls) {
        expect(call.headers["Authorization"]).toBe("Bearer settler-api-key-123");
        expect(call.headers["X-Settler-Tenant-ID"]).toBe("tenant-ml-42");
      }
    });
  });

  describe("(c) circuit breaker open / 15s reset behavior", () => {
    it("opens after 5 failures, fast-fails without fetch, and resets after 15s", async () => {
      let nowMs = 1_000_000;
      jest.spyOn(Date, "now").mockImplementation(() => nowMs);

      const circuitBreaker = new ExceptionModelCircuitBreaker({
        failureThreshold: 5,
        resetTimeoutMs: 15_000,
      });

      let shouldFail = true;
      const fetchMock = jest.fn(async () => {
        if (shouldFail) {
          return new Response("Upstream Failure", { status: 503 });
        }
        return new Response(
          JSON.stringify(buildMockPredictionResponse({ trace_id: "trc_recovered" })),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        );
      });

      const client = new ExceptionModelClient({
        baseUrl: "https://model.internal.settler.dev",
        apiKey: "cb-key",
        timeoutMs: 500,
        circuitBreaker,
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      for (let i = 0; i < 4; i++) {
        const res = await predictExceptionArchetypeWithModel(
          {
            tenantId: "tenant-cb",
            matchType: "unmatched",
            amountDiff: 200,
            hasTargetTransaction: true,
          },
          { client }
        );
        expect(res.fallbackActive).toBe(true);
        expect(res.fallbackReason).toBe("service_unavailable_or_timeout");
        expect(circuitBreaker.getState()).toBe("CLOSED");
      }

      // 5th consecutive failure trips the circuit breaker to OPEN
      const fifth = await predictExceptionArchetypeWithModel(
        {
          tenantId: "tenant-cb",
          matchType: "unmatched",
          amountDiff: 200,
          hasTargetTransaction: true,
        },
        { client }
      );
      expect(fifth.fallbackActive).toBe(true);
      expect(circuitBreaker.getState()).toBe("OPEN");
      expect(fetchMock).toHaveBeenCalledTimes(5);

      // While OPEN (< 15s), subsequent call fast-fails without invoking fetch
      nowMs += 10_000;
      const fastFailed = await predictExceptionArchetypeWithModel(
        {
          tenantId: "tenant-cb",
          matchType: "unmatched",
          amountDiff: 200,
          hasTargetTransaction: true,
        },
        { client }
      );
      expect(fastFailed.fallbackActive).toBe(true);
      expect(fastFailed.fallbackReason).toBe("circuit_open");
      expect(fetchMock).toHaveBeenCalledTimes(5);

      // After 15s reset timeout, breaker transitions to HALF_OPEN and recovers on success
      nowMs += 5_000;
      expect(circuitBreaker.getState()).toBe("HALF_OPEN");
      shouldFail = false;

      const recovered = await predictExceptionArchetypeWithModel(
        {
          tenantId: "tenant-cb",
          matchType: "unmatched",
          amountDiff: 200,
          hasTargetTransaction: true,
        },
        { client }
      );
      expect(fetchMock).toHaveBeenCalledTimes(6);
      expect(recovered.isMlPredicted).toBe(true);
      expect(recovered.fallbackActive).toBe(false);
      expect(recovered.traceId).toBe("trc_recovered");
      expect(circuitBreaker.getState()).toBe("CLOSED");
      expect(circuitBreaker.getFailureCount()).toBe(0);
    });
  });

  describe("(d) resolved_archetype feedback, override metrics, and SETTLER_MAX_BATCH_SIZE chunking", () => {
    it("forwards optional resolved_archetype on /feedback and parses archetype_override_* on /feedback/metrics", async () => {
      process.env.SETTLER_EXCEPTION_MODEL_URL = "https://model.internal.settler.dev";
      process.env.SETTLER_MODEL_API_KEY = "settler-key";

      const sentBodies: Array<Record<string, unknown>> = [];
      globalThis.fetch = jest.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/feedback")) {
          sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              status: "recorded",
              tenant_id: "tenant-arch-1",
              exception_id: "exc-arch-1",
              actual_resolution: "manual",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes("/feedback/metrics")) {
          return new Response(
            JSON.stringify({
              tenant_id: "tenant-arch-1",
              total_adjudications: 10,
              override_count: 3,
              override_rate: 0.3,
              archetype_override_count: 2,
              archetype_override_rate: 0.2,
              avg_duration_ms: 420,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("Not Found", { status: 404 });
      }) as unknown as typeof fetch;

      const ack = await submitExceptionFeedback({
        tenant_id: "tenant-arch-1",
        exception_id: "exc-arch-1",
        predicted_archetype: "AMOUNT_MISMATCH",
        resolved_archetype: "DATE_DRIFT",
        actual_resolution: "manual",
        resolution_code: "TIMING_DIFFERENCE_ACCEPTED",
        adjudicator_id: "op-1",
      });
      expect(ack.status).toBe("recorded");
      expect(sentBodies[0]?.resolved_archetype).toBe("DATE_DRIFT");

      const client = new ExceptionModelClient({
        baseUrl: "https://model.internal.settler.dev",
        apiKey: "settler-key",
      });
      const metrics = await client.getFeedbackMetrics("tenant-arch-1");
      expect(metrics.archetype_override_count).toBe(2);
      expect(metrics.archetype_override_rate).toBe(0.2);

      delete process.env.SETTLER_MODEL_API_KEY;
    });

    it("chunks predictBatchWithModel requests using SETTLER_MAX_BATCH_SIZE", async () => {
      const prevMax = process.env.SETTLER_MAX_BATCH_SIZE;
      process.env.SETTLER_EXCEPTION_MODEL_URL = "https://model.internal.settler.dev";
      process.env.SETTLER_MODEL_API_KEY = "settler-key";
      process.env.SETTLER_MAX_BATCH_SIZE = "2";

      const chunkSizes: number[] = [];
      globalThis.fetch = jest.fn(
        async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { records: unknown[] };
          chunkSizes.push(body.records.length);
          return new Response(
            JSON.stringify({
              tenant_id: "tenant-batch",
              predictions: body.records.map((_, i) =>
                buildMockPredictionResponse({ trace_id: `trc_${chunkSizes.length}_${i}` })
              ),
              count: body.records.length,
              latency_ms: 5,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
      ) as unknown as typeof fetch;

      try {
        const res = await predictBatchWithModel("tenant-batch", [
          { matchType: "unmatched", amountDiff: 10, hasTargetTransaction: true },
          { matchType: "unmatched", amountDiff: 20, hasTargetTransaction: true },
          { matchType: "unmatched", amountDiff: 30, hasTargetTransaction: true },
        ]);
        expect(chunkSizes).toEqual([2, 1]);
        expect(res).toHaveLength(3);
        expect(res.every((r) => r.isMlPredicted)).toBe(true);
      } finally {
        if (prevMax !== undefined) {
          process.env.SETTLER_MAX_BATCH_SIZE = prevMax;
        } else {
          delete process.env.SETTLER_MAX_BATCH_SIZE;
        }
        delete process.env.SETTLER_MODEL_API_KEY;
      }
    });
  });
});
