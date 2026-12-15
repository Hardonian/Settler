/**
 * External Transparency Log & Witness Epoch Anchoring (Anti-Retroactive Forgery)
 *
 * Periodically anchors Settler's Sparse Merkle Tree (SMT) epoch roots into an
 * append-only external witness log (Sigstore Rekor, RFC 6962 transparency witness,
 * or WORM S3 Object Lock) with SHA-384 chain continuity and optional PQC witness
 * countersignatures (ML-DSA-65 / SLH-DSA-SHA2-128s).
 *
 * Security guarantee:
 * Even if an internal signing key is compromised years after an audit close,
 * an attacker cannot retroactively forge or alter an externally anchored epoch
 * root because SHA-384/SHA-512 hash commitments are preimage-resistant under
 * both classical and quantum adversaries.
 */

import crypto from "node:crypto";
import { canonicalHash, canonicalJson } from "./canonical-json.js";
import {
  signDetachedEnvelope,
  verifyDetachedSignatureEnvelope,
  type DetachedSignatureEnvelope,
  type SinglePqcSignatureAlgorithm,
} from "./pqc.js";

export type TransparencyWitnessProvider = "rfc6962-witness" | "sigstore-rekor" | "worm-s3";

export interface EpochAnchorPayload {
  version: "settler-anchor/v1";
  tenantId: string;
  epochId: string;
  smtRootHex: string;
  hashAlgorithm: "sha384" | "sha512";
  previousAnchorHash: string | null;
  anchoredAtIso: string;
  provider: TransparencyWitnessProvider;
  externalLogIndex?: number;
  externalLogEntryId?: string;
}

export interface EpochAnchorReceipt {
  payload: EpochAnchorPayload;
  /** RFC 6962 domain-separated SHA-384 leaf hash (0x00 || canonicalJson(payload)) */
  anchorLeafHash: string;
  /** Optional post-quantum witness countersignature (ML-DSA-65 / SLH-DSA-SHA2-128s) */
  witnessSignature?: DetachedSignatureEnvelope;
}

export interface WitnessAnchorTransport {
  provider: TransparencyWitnessProvider;
  submit(
    payload: EpochAnchorPayload,
    anchorLeafHash: string
  ): Promise<{
    externalLogIndex?: number;
    externalLogEntryId?: string;
    witnessSignature?: DetachedSignatureEnvelope;
  }>;
}

export interface AnchorVerificationResult {
  valid: boolean;
  chainContinuous: boolean;
  witnessVerified: boolean;
  quantumSafeWitness: boolean;
  errors: string[];
}

/**
 * Compute RFC 6962 domain-separated leaf commitment over canonical EpochAnchorPayload
 */
export function buildAnchorLeafHash(payload: EpochAnchorPayload): string {
  const canonical = canonicalJson(payload);
  return crypto
    .createHash(payload.hashAlgorithm)
    .update(Buffer.concat([Buffer.from([0x00]), Buffer.from(canonical, "utf8")]))
    .digest("hex");
}

/**
 * Create a self-verifiable epoch anchor receipt (optionally countersigned with ML-DSA-65 / SLH-DSA)
 */
export function createEpochAnchorReceipt(params: {
  tenantId: string;
  epochId: string;
  smtRootHex: string;
  previousAnchorHash?: string | null;
  provider?: TransparencyWitnessProvider;
  hashAlgorithm?: "sha384" | "sha512";
  anchoredAtIso?: string;
  externalLogIndex?: number;
  externalLogEntryId?: string;
  witnessSigningKey?: {
    keyId: string;
    privateKeyPem: string;
    algorithm: Exclude<SinglePqcSignatureAlgorithm, "ed25519">;
  };
}): EpochAnchorReceipt {
  if (!params.tenantId) {
    throw new Error("tenantId is required for epoch anchoring");
  }

  const payload: EpochAnchorPayload = {
    version: "settler-anchor/v1",
    tenantId: params.tenantId,
    epochId: params.epochId,
    smtRootHex: params.smtRootHex,
    hashAlgorithm: params.hashAlgorithm ?? "sha384",
    previousAnchorHash: params.previousAnchorHash ?? null,
    anchoredAtIso: params.anchoredAtIso ?? new Date().toISOString(),
    provider: params.provider ?? "rfc6962-witness",
    ...(params.externalLogIndex !== undefined ? { externalLogIndex: params.externalLogIndex } : {}),
    ...(params.externalLogEntryId ? { externalLogEntryId: params.externalLogEntryId } : {}),
  };

  const anchorLeafHash = buildAnchorLeafHash(payload);

  const witnessSignature = params.witnessSigningKey
    ? signDetachedEnvelope(
        "transparency-anchor",
        anchorLeafHash,
        params.witnessSigningKey.privateKeyPem,
        params.witnessSigningKey.keyId,
        params.witnessSigningKey.algorithm,
        payload.anchoredAtIso
      )
    : undefined;

  return {
    payload,
    anchorLeafHash,
    ...(witnessSignature ? { witnessSignature } : {}),
  };
}

/**
 * Submit an epoch root to a pluggable external transparency log / WORM witness
 */
export async function anchorEpochRoot(
  params: {
    tenantId: string;
    epochId: string;
    smtRootHex: string;
    previousAnchorHash?: string | null;
    hashAlgorithm?: "sha384" | "sha512";
    anchoredAtIso?: string;
  },
  transport: WitnessAnchorTransport
): Promise<EpochAnchorReceipt> {
  if (!params.tenantId) {
    throw new Error("tenantId is required for epoch anchoring");
  }

  const basePayload: EpochAnchorPayload = {
    version: "settler-anchor/v1",
    tenantId: params.tenantId,
    epochId: params.epochId,
    smtRootHex: params.smtRootHex,
    hashAlgorithm: params.hashAlgorithm ?? "sha384",
    previousAnchorHash: params.previousAnchorHash ?? null,
    anchoredAtIso: params.anchoredAtIso ?? new Date().toISOString(),
    provider: transport.provider,
  };

  const preliminaryLeaf = buildAnchorLeafHash(basePayload);
  const receiptMeta = await transport.submit(basePayload, preliminaryLeaf);

  const finalPayload: EpochAnchorPayload = {
    ...basePayload,
    ...(receiptMeta.externalLogIndex !== undefined
      ? { externalLogIndex: receiptMeta.externalLogIndex }
      : {}),
    ...(receiptMeta.externalLogEntryId
      ? { externalLogEntryId: receiptMeta.externalLogEntryId }
      : {}),
  };
  const anchorLeafHash = buildAnchorLeafHash(finalPayload);

  return {
    payload: finalPayload,
    anchorLeafHash,
    ...(receiptMeta.witnessSignature ? { witnessSignature: receiptMeta.witnessSignature } : {}),
  };
}

/**
 * Verify an EpochAnchorReceipt's hash integrity, chain continuity, and optional PQC witness signature
 */
export function verifyEpochAnchorReceipt(
  receipt: EpochAnchorReceipt,
  options: {
    expectedTenantId?: string;
    expectedPreviousAnchorHash?: string | null;
    witnessPublicKeyPem?: string;
    requireWitnessSignature?: boolean;
  } = {}
): AnchorVerificationResult {
  const errors: string[] = [];
  let chainContinuous = true;
  let witnessVerified = false;
  let quantumSafeWitness = false;

  if (receipt.payload.version !== "settler-anchor/v1") {
    errors.push(`Unsupported anchor version: ${String(receipt.payload.version)}`);
  }

  if (options.expectedTenantId && receipt.payload.tenantId !== options.expectedTenantId) {
    errors.push(
      `Tenant mismatch in anchor receipt: expected '${options.expectedTenantId}', got '${receipt.payload.tenantId}'`
    );
  }

  const recomputedLeaf = buildAnchorLeafHash(receipt.payload);
  if (recomputedLeaf !== receipt.anchorLeafHash) {
    errors.push("Anchor leaf hash mismatch — receipt payload has been altered");
  }

  if (
    options.expectedPreviousAnchorHash !== undefined &&
    receipt.payload.previousAnchorHash !== options.expectedPreviousAnchorHash
  ) {
    chainContinuous = false;
    errors.push("Epoch anchor chain discontinuity detected");
  }

  if (receipt.witnessSignature) {
    if (options.witnessPublicKeyPem) {
      const sigResult = verifyDetachedSignatureEnvelope(
        "transparency-anchor",
        receipt.anchorLeafHash,
        receipt.witnessSignature,
        options.witnessPublicKeyPem
      );
      if (!sigResult.valid) {
        errors.push(sigResult.reason ?? "Witness PQC signature verification failed");
      } else {
        witnessVerified = true;
        quantumSafeWitness = sigResult.quantumSafe;
      }
    } else if (options.requireWitnessSignature) {
      errors.push("Witness signature required but no witnessPublicKeyPem provided");
    }
  } else if (options.requireWitnessSignature) {
    errors.push("Anchor receipt missing required PQC witness signature");
  }

  return {
    valid: errors.length === 0,
    chainContinuous,
    witnessVerified,
    quantumSafeWitness,
    errors,
  };
}

/**
 * Verify a sequential chain of epoch anchor receipts for a tenant
 */
export function verifyEpochAnchorChain(
  receipts: EpochAnchorReceipt[],
  options: {
    tenantId: string;
    witnessPublicKeyPem?: string;
    requireWitnessSignature?: boolean;
  }
): { valid: boolean; verifiedCount: number; chainHeadHash: string | null; errors: string[] } {
  const errors: string[] = [];
  let prevHash: string | null = null;

  for (let i = 0; i < receipts.length; i += 1) {
    const receipt = receipts[i]!;
    const res = verifyEpochAnchorReceipt(receipt, {
      expectedTenantId: options.tenantId,
      expectedPreviousAnchorHash: prevHash,
      witnessPublicKeyPem: options.witnessPublicKeyPem,
      requireWitnessSignature: options.requireWitnessSignature,
    });
    if (!res.valid) {
      errors.push(...res.errors.map((e) => `epoch[${i}] (${receipt.payload.epochId}): ${e}`));
    }
    prevHash = receipt.anchorLeafHash;
  }

  // Deterministic summary commitment over the entire verified chain
  const chainHeadHash =
    receipts.length > 0
      ? canonicalHash(
          receipts.map((r) => r.anchorLeafHash),
          "sha384"
        )
      : null;

  return {
    valid: errors.length === 0,
    verifiedCount: errors.length === 0 ? receipts.length : 0,
    chainHeadHash,
    errors,
  };
}
