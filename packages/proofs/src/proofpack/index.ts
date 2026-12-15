/**
 * ProofPack Service
 *
 * Structured proof packages for reconciliation audit trails,
 * compliance exports, and evidence packages.
 *
 * A proof package is a collection of evidence artifacts bundled
 * with integrity verification and completeness assessment.
 */

import { canonicalHash, canonicalSha256, type CanonicalHashAlgorithm } from "../canonical-json.js";
import type {
  EvidenceArtifact,
  EvidenceArtifactType,
  ProofCompletenessModel,
} from "../evidence/index.js";
import {
  verifyArchiveSeal,
  verifyDetachedSignatureEnvelope,
  type DetachedSignatureEnvelope,
  type HybridPublicKeyBundle,
} from "../pqc.js";

export type ProofPackageType =
  | "run_summary"
  | "exception_resolution"
  | "audit_export"
  | "compliance_report"
  | "policy_change_approval"
  | "reconciliation_certificate";

export type ProofPackageStatus = "draft" | "finalized" | "archived" | "expired";

export interface ProofPackageConfig {
  packageType: ProofPackageType;
  scope: "run" | "job" | "tenant" | "custom";
  scopeIds?: string[];
  requiredEvidenceTypes?: EvidenceArtifactType[];
  includeDegraded?: boolean;
  narrativeTemplate?: string;
}

export interface ProofPackage {
  id: string;
  tenantId: string;
  packageType: ProofPackageType;
  packageKey: string;
  evidenceIds: string[];
  scopeIds?: string[];
  summary: ProofPackageSummary;
  narrative?: string;
  completeness: ProofCompletenessModel;
  packageHash: string;
  signature?: string;
  signatureEnvelope?: DetachedSignatureEnvelope;
  archiveSeal?: DetachedSignatureEnvelope;
  hashAlgorithm?: CanonicalHashAlgorithm;
  attested: boolean;
  attestations: ProofAttestation[];
  status: ProofPackageStatus;
  finalizedAt?: string;
  archivedAt?: string;
  exportFormat?: string;
  exportedAt?: string;
  createdAt: string;
}

export interface ProofPackageSummary {
  artifactCount: number;
  artifactTypes: Record<string, number>;
  reliabilityRange: { min: number; max: number; avg: number };
  degradationSummary: { total: number; byReason: Record<string, number> };
  attestationSummary: { total: number; byMethod: Record<string, number> };
}

export interface ProofAttestation {
  attestedBy: string;
  attestedAt: string;
  method: "manual" | "automated" | "cryptographic";
  signature?: string;
  notes?: string;
}

export interface ProofPackageQuery {
  tenantId: string;
  packageType?: ProofPackageType;
  status?: ProofPackageStatus;
  scopeIds?: string[];
  fromDate?: string;
  toDate?: string;
  limit?: number;
  offset?: number;
}

export interface ProofPackageCreateInput {
  tenantId: string;
  config: ProofPackageConfig;
  evidence: EvidenceArtifact[];
  narrative?: string;
  createdBy?: string;
}

/**
 * Generate a unique package key
 */
export function generatePackageKey(
  packageType: ProofPackageType,
  scope: string,
  scopeId: string,
  timestamp?: string
): string {
  const ts = timestamp ?? new Date().toISOString().replace(/[:.]/g, "-");
  return `${packageType}::${scope}::${scopeId}::${ts}`;
}

/**
 * Compute package hash from evidence artifacts
 */
export function computePackageHash(
  evidenceIds: string[],
  packageType: ProofPackageType,
  scopeIds: string[],
  algorithm: CanonicalHashAlgorithm = "sha256"
): string {
  const payload = {
    evidenceIds: [...evidenceIds].sort(),
    packageType,
    scopeIds: [...scopeIds].sort(),
  };
  return algorithm === "sha256" ? canonicalSha256(payload) : canonicalHash(payload, algorithm);
}

/**
 * Build proof package summary from evidence
 */
export function buildProofSummary(evidence: EvidenceArtifact[]): ProofPackageSummary {
  const artifactTypes: Record<string, number> = {};
  let minReliability = 1.0;
  let maxReliability = 0.0;
  let totalReliability = 0;
  let reliabilityCount = 0;
  const degradationByReason: Record<string, number> = {};
  const attestationByMethod: Record<string, number> = {};

  for (const artifact of evidence) {
    // Artifact type counts
    artifactTypes[artifact.artifactType] = (artifactTypes[artifact.artifactType] ?? 0) + 1;

    // Reliability range
    if (artifact.reliabilityScore !== undefined) {
      minReliability = Math.min(minReliability, artifact.reliabilityScore);
      maxReliability = Math.max(maxReliability, artifact.reliabilityScore);
      totalReliability += artifact.reliabilityScore;
      reliabilityCount++;
    }

    // Degradation summary
    if (artifact.degraded) {
      for (const reason of artifact.degradedReasons) {
        degradationByReason[reason] = (degradationByReason[reason] ?? 0) + 1;
      }
    }

    // Attestation summary
    if (artifact.attested) {
      const method = artifact.attestedBy ? "manual" : "automated";
      attestationByMethod[method] = (attestationByMethod[method] ?? 0) + 1;
    }
  }

  return {
    artifactCount: evidence.length,
    artifactTypes,
    reliabilityRange: {
      min: reliabilityCount > 0 ? Math.round(minReliability * 10000) / 10000 : 0,
      max: reliabilityCount > 0 ? Math.round(maxReliability * 10000) / 10000 : 0,
      avg:
        reliabilityCount > 0
          ? Math.round((totalReliability / reliabilityCount) * 10000) / 10000
          : 0,
    },
    degradationSummary: {
      total: evidence.filter((e) => e.degraded).length,
      byReason: degradationByReason,
    },
    attestationSummary: {
      total: evidence.filter((e) => e.attested).length,
      byMethod: attestationByMethod,
    },
  };
}

/**
 * Generate audit narrative for a proof package
 */
export function generateAuditNarrative(
  packageType: ProofPackageType,
  evidence: EvidenceArtifact[],
  options: {
    includeGaps?: boolean;
    includeRecommendations?: boolean;
  } = {}
): string {
  const summary = buildProofSummary(evidence);

  const lines: string[] = [];
  lines.push(`Proof Package Summary (${packageType})`);
  lines.push("=".repeat(50));
  lines.push("");
  lines.push(`Total Evidence Artifacts: ${summary.artifactCount}`);
  lines.push(
    `Artifact Types: ${Object.entries(summary.artifactTypes)
      .map(([k, v]) => `${k} (${v})`)
      .join(", ")}`
  );
  lines.push("");

  lines.push("Reliability Metrics:");
  lines.push(`  - Average: ${(summary.reliabilityRange.avg * 100).toFixed(1)}%`);
  lines.push(
    `  - Range: ${(summary.reliabilityRange.min * 100).toFixed(1)}% - ${(summary.reliabilityRange.max * 100).toFixed(1)}%`
  );
  lines.push("");

  if (summary.degradationSummary.total > 0) {
    lines.push(`Degraded Evidence: ${summary.degradationSummary.total} artifact(s)`);
    lines.push("  Reasons:");
    for (const [reason, count] of Object.entries(summary.degradationSummary.byReason)) {
      lines.push(`    - ${reason}: ${count}`);
    }
    lines.push("");
  }

  if (summary.attestationSummary.total > 0) {
    lines.push(`Attested Evidence: ${summary.attestationSummary.total} artifact(s)`);
    lines.push(
      `  Methods: ${Object.entries(summary.attestationSummary.byMethod)
        .map(([k, v]) => `${k} (${v})`)
        .join(", ")}`
    );
    lines.push("");
  }

  if (options.includeGaps) {
    lines.push("Evidence Gaps:");
    const degradedEvidence = evidence.filter((e) => e.degraded);
    if (degradedEvidence.length === 0) {
      lines.push("  None identified.");
    } else {
      for (const artifact of degradedEvidence) {
        lines.push(
          `  - ${artifact.artifactType}: ${artifact.degradedReasons.join(", ") || "reliability below threshold"}`
        );
      }
    }
    lines.push("");
  }

  if (options.includeRecommendations) {
    lines.push("Recommendations:");
    if (summary.reliabilityRange.avg < 0.7) {
      lines.push("  - Consider improving data source reliability to increase evidence confidence");
    }
    if (summary.degradationSummary.total > summary.artifactCount * 0.2) {
      lines.push("  - High proportion of degraded evidence - review data freshness policies");
    }
    if (summary.attestationSummary.total < summary.artifactCount * 0.5) {
      lines.push("  - Consider manual attestation for critical evidence artifacts");
    }
    if (lines[lines.length - 1] === "Recommendations:") {
      lines.push("  - No specific recommendations at this time");
    }
  }

  lines.push("");
  lines.push(`Generated: ${new Date().toISOString()}`);

  return lines.join("\n");
}

/**
 * Export proof package for external consumption
 */
export interface ProofPackageExport {
  version: string;
  exportedAt: string;
  package: {
    id: string;
    type: ProofPackageType;
    key: string;
    status: ProofPackageStatus;
    scope: string;
    scopeIds: string[];
    summary: ProofPackageSummary;
    narrative?: string;
    packageHash: string;
    signature?: string;
    signatureEnvelope?: DetachedSignatureEnvelope;
    archiveSeal?: DetachedSignatureEnvelope;
    attestations: ProofAttestation[];
  };
  evidence: EvidenceArtifact[];
  completeness: ProofCompletenessModel;
  integrity: {
    packageHash: string;
    evidenceHashes: Record<string, string>;
    algorithm: string;
  };
}

export function exportProofPackage(
  pkg: ProofPackage,
  evidence: EvidenceArtifact[],
  completeness: ProofCompletenessModel
): ProofPackageExport {
  const evidenceHashes: Record<string, string> = {};
  for (const artifact of evidence) {
    evidenceHashes[artifact.id] = artifact.payloadHash;
  }

  const algorithm: CanonicalHashAlgorithm = pkg.hashAlgorithm ?? "sha256";

  return {
    version: pkg.signatureEnvelope || pkg.archiveSeal || algorithm !== "sha256" ? "2.0" : "1.0",
    exportedAt: new Date().toISOString(),
    package: {
      id: pkg.id,
      type: pkg.packageType,
      key: pkg.packageKey,
      status: pkg.status,
      scope: "run", // Would be derived from config
      scopeIds: pkg.scopeIds ?? pkg.evidenceIds,
      summary: pkg.summary,
      narrative: pkg.narrative,
      packageHash: pkg.packageHash,
      signature: pkg.signature,
      ...(pkg.signatureEnvelope ? { signatureEnvelope: pkg.signatureEnvelope } : {}),
      ...(pkg.archiveSeal ? { archiveSeal: pkg.archiveSeal } : {}),
      attestations: pkg.attestations,
    },
    evidence,
    completeness,
    integrity: {
      packageHash: pkg.packageHash,
      evidenceHashes,
      algorithm,
    },
  };
}

/**
 * Verify proof package integrity
 */
export interface ProofIntegrityVerifyOptions {
  /** Verifier public key (PEM string for single algorithm, or HybridPublicKeyBundle for hybrid) */
  verifierKey?: string | HybridPublicKeyBundle;
  /** Optional SLH-DSA public key PEM to verify long-term hash-based archiveSeal */
  archiveSealPublicKeyPem?: string;
  /** Fail verification if no valid cryptographic signature envelope is present */
  requireSignature?: boolean;
  /** Fail verification unless verified signature uses a post-quantum or hybrid scheme */
  requirePostQuantum?: boolean;
  /** Expected signature domain (defaults to "proofpack") */
  signatureDomain?: string;
}

export interface ProofIntegrityResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  verifiedAt: string;
  signatureVerified?: boolean;
  postQuantumVerified?: boolean;
  archiveSealVerified?: boolean;
}

function resolveHashAlgorithm(raw?: string): CanonicalHashAlgorithm {
  if (raw === "sha384" || raw === "sha512") {
    return raw;
  }
  return "sha256";
}

export function verifyProofIntegrity(
  exported: ProofPackageExport,
  options: ProofIntegrityVerifyOptions = {}
): ProofIntegrityResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  let signatureVerified = false;
  let postQuantumVerified = false;
  let archiveSealVerified = false;

  const hashAlgorithm = resolveHashAlgorithm(exported.integrity?.algorithm);
  if (
    exported.integrity?.algorithm &&
    !["sha256", "sha384", "sha512"].includes(exported.integrity.algorithm)
  ) {
    errors.push(`Unsupported integrity hash algorithm: ${exported.integrity.algorithm}`);
  }

  // Verify package hash
  const computedHash = canonicalHash(
    {
      evidenceIds: exported.evidence.map((e) => e.id).sort(),
      packageType: exported.package.type,
      scopeIds: [...exported.package.scopeIds].sort(),
    },
    hashAlgorithm
  );

  if (computedHash !== exported.package.packageHash) {
    errors.push("Package hash mismatch - evidence may have been tampered with");
  }

  if (
    exported.integrity?.packageHash &&
    exported.integrity.packageHash !== exported.package.packageHash
  ) {
    errors.push("Integrity envelope packageHash mismatch");
  }

  // Verify evidence hashes
  for (const artifact of exported.evidence) {
    const computedArtifactHash = canonicalHash(artifact.payload, hashAlgorithm);

    if (computedArtifactHash !== artifact.payloadHash) {
      errors.push(`Evidence artifact ${artifact.id} hash mismatch`);
    }
    const recordedEnvelopeHash = exported.integrity?.evidenceHashes?.[artifact.id];
    if (recordedEnvelopeHash && recordedEnvelopeHash !== computedArtifactHash) {
      errors.push(`Evidence artifact ${artifact.id} envelope digest mismatch`);
    }
  }

  // Check for degraded evidence
  const degradedCount = exported.evidence.filter((e) => e.degraded).length;
  if (degradedCount > 0) {
    warnings.push(`${degradedCount} evidence artifact(s) are degraded`);
  }

  // Verify detached PQC / hybrid signature envelope if present or required
  const domain = options.signatureDomain ?? "proofpack";
  if (exported.package.signatureEnvelope) {
    if (options.verifierKey) {
      const sigResult = verifyDetachedSignatureEnvelope(
        domain,
        exported.package.packageHash,
        exported.package.signatureEnvelope,
        options.verifierKey
      );
      if (!sigResult.valid) {
        errors.push(sigResult.reason ?? "Cryptographic signature envelope verification failed");
      } else {
        signatureVerified = true;
        postQuantumVerified = sigResult.quantumSafe;
        if (options.requirePostQuantum && !sigResult.quantumSafe) {
          errors.push(
            `Post-quantum signature required, but package was signed with classical '${sigResult.algorithm}'`
          );
        }
      }
    } else if (options.requireSignature || options.requirePostQuantum) {
      errors.push("Signature verification required, but no verifierKey was provided");
    } else {
      warnings.push("Cryptographic signature envelope present but no verifierKey provided");
    }
  } else if (exported.package.signature) {
    if (options.requireSignature || options.requirePostQuantum) {
      errors.push(
        "Legacy unverified signature string cannot satisfy cryptographic signature requirement"
      );
    } else {
      warnings.push("Cryptographic signature present but not verified in this check");
    }
  } else if (options.requireSignature || options.requirePostQuantum) {
    errors.push("Proof package is missing a required cryptographic signature envelope");
  }

  // Verify stateless hash-based SLH-DSA archive seal if present
  if (exported.package.archiveSeal) {
    if (options.archiveSealPublicKeyPem) {
      const sealOk = verifyArchiveSeal(
        exported.package.packageHash,
        options.archiveSealPublicKeyPem,
        exported.package.archiveSeal
      );
      if (!sealOk) {
        errors.push("SLH-DSA post-quantum archive seal verification failed");
      } else {
        archiveSealVerified = true;
        postQuantumVerified = true;
      }
    } else {
      warnings.push("SLH-DSA archive seal present but no archiveSealPublicKeyPem provided");
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    verifiedAt: new Date().toISOString(),
    signatureVerified,
    postQuantumVerified,
    archiveSealVerified,
  };
}

export * from "./airgapped.js";
