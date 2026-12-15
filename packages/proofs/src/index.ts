/**
 * @settler/proofs
 *
 * Evidence and proof package services for reconciliation audit trails,
 * compliance exports, and trust verification.
 *
 * @example
 * ```typescript
 * import { EvidenceService, ProofPackService } from "@settler/proofs";
 * ```
 */

export * from "./evidence/index.js";
export * from "./proofpack/index.js";
export * from "./proofpack/threshold-attestation.js";
export * from "./proofpack/webauthn-quorum.js";
export * from "./pqc.js";
export * from "./transparency-anchor.js";
export * from "./audit-sampling.js";
export * from "./compact-smt.js";
export {
  canonicalJson,
  canonicalHash,
  canonicalSha256,
  canonicalSha384,
  canonicalSha512,
  type CanonicalHashAlgorithm,
} from "./canonical-json.js";
