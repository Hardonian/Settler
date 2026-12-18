type ReconciliationCoreModule = typeof import("@settler/reconciliation-core");

const sharedReconciliationCore = require("@settler/reconciliation-core") as Partial<
  Pick<
    ReconciliationCoreModule,
    "EXCEPTION_MATCH_TYPES" | "normalizeExceptionResolutionReason" | "predictExceptionArchetype"
  >
>;

const sharedExceptionWorkbench =
  require("../../../../reconciliation-core/dist/exception-workbench.js") as Pick<
    ReconciliationCoreModule,
    "EXCEPTION_MATCH_TYPES"
  >;

const sharedExceptionIntelligence =
  require("../../../../reconciliation-core/dist/exception-intelligence.js") as Pick<
    ReconciliationCoreModule,
    "normalizeExceptionResolutionReason" | "predictExceptionArchetype"
  >;

export const EXCEPTION_MATCH_TYPES: readonly string[] = Array.isArray(
  sharedReconciliationCore.EXCEPTION_MATCH_TYPES
)
  ? sharedReconciliationCore.EXCEPTION_MATCH_TYPES
  : sharedExceptionWorkbench.EXCEPTION_MATCH_TYPES;

export const normalizeExceptionResolutionReason: ReconciliationCoreModule["normalizeExceptionResolutionReason"] =
  typeof sharedReconciliationCore.normalizeExceptionResolutionReason === "function"
    ? sharedReconciliationCore.normalizeExceptionResolutionReason
    : sharedExceptionIntelligence.normalizeExceptionResolutionReason;

export const predictExceptionArchetype: ReconciliationCoreModule["predictExceptionArchetype"] =
  typeof sharedReconciliationCore.predictExceptionArchetype === "function"
    ? sharedReconciliationCore.predictExceptionArchetype
    : sharedExceptionIntelligence.predictExceptionArchetype;

export {
  EXCEPTION_MODEL_CONTRACT_VERSION,
  DEFAULT_EXCEPTION_MODEL_TIMEOUT_MS,
  DEFAULT_EXCEPTION_MODEL_MAX_BATCH_SIZE,
  DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
  DEFAULT_CIRCUIT_RESET_TIMEOUT_MS,
  MatchStatusSchema,
  ExceptionCategorySchema,
  ExceptionArchetypeCodeSchema,
  SeverityLevelSchema,
  DecisionModeSchema,
  PredictionResponseSchema,
  BatchPredictionResponseSchema,
  ServiceHealthResponseSchema,
  FeedbackAckResponseSchema,
  FeedbackMetricsResponseSchema,
  FeatureAttributionSchema,
  ExplanationResponseSchema,
  CircuitOpenError,
  ExceptionModelCircuitBreaker,
  ExceptionModelClient,
  getDefaultExceptionModelClient,
  resetDefaultExceptionModelClient,
  predictExceptionArchetypeWithModel,
  predictBatchWithModel,
  explainExceptionWithModel,
  submitExceptionFeedback,
} from "./exception-model-client";

export type {
  MatchStatus,
  ExceptionCategory,
  ExceptionArchetypeCode,
  SeverityLevel,
  DecisionMode,
  PredictionResponse,
  BatchPredictionResponse,
  ServiceHealthResponse,
  FeedbackAckResponse,
  FeedbackMetricsResponse,
  FeatureAttribution,
  ExplanationResponse,
  TransactionValues,
  ExceptionFeatureRecord,
  BatchFeatureRequest,
  AdjudicationFeedbackRecord,
  PredictExceptionWithModelArgs,
  PredictBatchItemArgs,
  ExceptionModelPrediction,
  FeedbackSubmissionResult,
  CircuitState,
  CircuitBreakerOptions,
  ExceptionModelClientConfig,
  ExceptionModelCallOptions,
} from "./exception-model-client";
