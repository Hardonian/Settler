/**
 * Multi-Party Threshold Cryptographic Attestation Service
 *
 * Implements M-of-N threshold attestation for ProofPackages,
 * month-end ledger locks, and compliance audit certificates.
 *
 * Supports classical Ed25519, post-quantum NIST FIPS 204/205 (ML-DSA-65/87,
 * SLH-DSA-SHA2-128s/128f), and AND-composed Hybrid (Ed25519 + ML-DSA-65)
 * attestations with optional `requirePostQuantum` quorum enforcement.
 */

import { verify, sign, createPublicKey } from "node:crypto";
import { canonicalSha256 } from "../canonical-json.js";
import {
  isQuantumSafeSignatureAlgorithm,
  type PqcSignatureAlgorithm,
  type SinglePqcSignatureAlgorithm,
} from "../pqc.js";

export type ThresholdRole = "CONTROLLER" | "CFO" | "AUDITOR" | "TREASURER" | "SYSTEM_OPERATOR";

export interface ThresholdSignerRole {
  keyId: string;
  publicKeyPem: string;
  role: ThresholdRole;
  identity: string;
  /**
   * Signing algorithm for this authorized key.
   * Defaults to "hybrid-ed25519-ml-dsa-65" when postQuantumPublicKeyPem is set,
   * otherwise "ed25519".
   */
  algorithm?: PqcSignatureAlgorithm;
  /**
   * Optional ML-DSA-65 public key PEM for hybrid Ed25519 + ML-DSA-65 attestations.
   */
  postQuantumPublicKeyPem?: string;
}

export interface ThresholdAttestationPolicy {
  policyId: string;
  tenantId: string;
  requiredQuorum: number; // M of N
  mandatoryRoles?: ThresholdRole[]; // e.g. at least 1 CONTROLLER and 1 AUDITOR
  authorizedSigners: ThresholdSignerRole[];
  /**
   * When true, only post-quantum or hybrid (Ed25519 + ML-DSA-65) signatures
   * count toward quorum and mandatory role requirements.
   */
  requirePostQuantum?: boolean;
}

export interface CollectedAttestationSignature {
  keyId: string;
  signatureHex: string;
  signedAtIso: string;
  /** Optional algorithm identifier; inferred from signer policy if omitted */
  algorithm?: PqcSignatureAlgorithm;
  /** Required when algorithm is "hybrid-ed25519-ml-dsa-65" (ML-DSA-65 signature hex) */
  postQuantumSignatureHex?: string;
}

export interface ThresholdAttestationManifest {
  policyId: string;
  policyHash: string;
  targetManifestRoot: string;
  collectedSignaturesCount: number;
  validSignaturesCount: number;
  postQuantumVerifiedCount: number;
  postQuantumPolicySatisfied: boolean;
  verifiedSigners: Array<{
    keyId: string;
    role: ThresholdRole;
    identity: string;
    algorithm?: PqcSignatureAlgorithm;
    quantumSafe?: boolean;
  }>;
  verifiedRoles: ThresholdRole[];
  quorumMet: boolean;
  mandatoryRolesSatisfied: boolean;
  missingMandatoryRoles: ThresholdRole[];
  valid: boolean;
  evaluationTimestamp: string;
}

function resolveSignerAlgorithm(signer: ThresholdSignerRole): PqcSignatureAlgorithm {
  if (signer.algorithm) {
    return signer.algorithm;
  }
  if (signer.postQuantumPublicKeyPem) {
    return "hybrid-ed25519-ml-dsa-65";
  }
  return "ed25519";
}

function verifySingleAlgorithmSignature(
  message: Buffer,
  publicKeyPem: string,
  signatureHex: string,
  expectedAlgorithm: SinglePqcSignatureAlgorithm
): boolean {
  if (!signatureHex || !/^[0-9a-fA-F]+$/.test(signatureHex) || signatureHex.length % 2 !== 0) {
    return false;
  }

  try {
    const keyObject = createPublicKey(publicKeyPem);
    const actualAlg = keyObject.asymmetricKeyType as string | undefined;
    if (actualAlg && actualAlg !== expectedAlgorithm) {
      return false;
    }
    return verify(null, message, keyObject, Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}

/**
 * Compute canonical hash of threshold policy
 */
export function computePolicyHash(policy: ThresholdAttestationPolicy): string {
  const hasPqcConfig =
    policy.requirePostQuantum !== undefined ||
    policy.authorizedSigners.some((s) => s.algorithm || s.postQuantumPublicKeyPem);

  const normalized: Record<string, unknown> = {
    policyId: policy.policyId,
    tenantId: policy.tenantId,
    requiredQuorum: policy.requiredQuorum,
    mandatoryRoles: policy.mandatoryRoles ? [...policy.mandatoryRoles].sort() : [],
    authorizedSigners: policy.authorizedSigners
      .map((s) => {
        const entry: Record<string, unknown> = {
          keyId: s.keyId,
          role: s.role,
          identity: s.identity,
          publicKeyPem: s.publicKeyPem.trim(),
        };
        if (s.algorithm) {
          entry.algorithm = s.algorithm;
        }
        if (s.postQuantumPublicKeyPem) {
          entry.postQuantumPublicKeyPem = s.postQuantumPublicKeyPem.trim();
        }
        return entry;
      })
      .sort((a, b) => String(a.keyId).localeCompare(String(b.keyId))),
  };

  if (hasPqcConfig && policy.requirePostQuantum !== undefined) {
    normalized.requirePostQuantum = policy.requirePostQuantum;
  }

  return canonicalSha256(normalized);
}

/**
 * Create a single-algorithm signature (Ed25519, ML-DSA-65/87, or SLH-DSA) over target manifest root
 */
export function signThresholdManifest(
  targetManifestRoot: string,
  privateKeyPem: string,
  keyId: string,
  signedAtIso?: string,
  algorithm?: SinglePqcSignatureAlgorithm
): CollectedAttestationSignature {
  const timestamp = signedAtIso ?? new Date().toISOString();
  const message = Buffer.from(`${targetManifestRoot}:${timestamp}`, "utf8");
  const signatureBuffer = sign(null, message, privateKeyPem);

  return {
    keyId,
    signatureHex: signatureBuffer.toString("hex"),
    signedAtIso: timestamp,
    ...(algorithm ? { algorithm } : {}),
  };
}

/**
 * Create an AND-composed Hybrid (Ed25519 + ML-DSA-65) threshold signature over target manifest root.
 * Both classical and post-quantum signatures are bound with distinct domain suffixes.
 */
export function signThresholdManifestHybrid(
  targetManifestRoot: string,
  keys: { classicalPrivateKeyPem: string; postQuantumPrivateKeyPem: string },
  keyId: string,
  signedAtIso?: string
): CollectedAttestationSignature {
  const timestamp = signedAtIso ?? new Date().toISOString();
  const classicalMessage = Buffer.from(`${targetManifestRoot}:${timestamp}:classical`, "utf8");
  const pqcMessage = Buffer.from(`${targetManifestRoot}:${timestamp}:pqc`, "utf8");

  const classicalSig = sign(null, classicalMessage, keys.classicalPrivateKeyPem);
  const pqcSig = sign(null, pqcMessage, keys.postQuantumPrivateKeyPem);

  return {
    keyId,
    algorithm: "hybrid-ed25519-ml-dsa-65",
    signatureHex: classicalSig.toString("hex"),
    postQuantumSignatureHex: pqcSig.toString("hex"),
    signedAtIso: timestamp,
  };
}

/**
 * Verify a threshold attestation against policy (supports Ed25519, ML-DSA, SLH-DSA, and Hybrid)
 */
export function verifyThresholdAttestation(
  targetManifestRoot: string,
  policy: ThresholdAttestationPolicy,
  signatures: CollectedAttestationSignature[]
): ThresholdAttestationManifest {
  const policyHash = computePolicyHash(policy);
  const signerMap = new Map<string, ThresholdSignerRole>();
  policy.authorizedSigners.forEach((s) => signerMap.set(s.keyId, s));

  const verifiedSigners: ThresholdAttestationManifest["verifiedSigners"] = [];
  const verifiedRolesSet = new Set<ThresholdRole>();
  const pqcVerifiedRolesSet = new Set<ThresholdRole>();
  const seenKeyIds = new Set<string>();
  let postQuantumVerifiedCount = 0;

  for (const sig of signatures) {
    // Prevent duplicate signature replay from same key
    if (seenKeyIds.has(sig.keyId)) continue;

    const authorized = signerMap.get(sig.keyId);
    if (!authorized) continue;

    const expectedAlg = resolveSignerAlgorithm(authorized);
    if (sig.algorithm && sig.algorithm !== expectedAlg) {
      continue;
    }

    let isSignatureValid = false;

    if (expectedAlg === "hybrid-ed25519-ml-dsa-65") {
      if (!authorized.postQuantumPublicKeyPem || !sig.postQuantumSignatureHex) {
        continue;
      }
      const classicalMessage = Buffer.from(
        `${targetManifestRoot}:${sig.signedAtIso}:classical`,
        "utf8"
      );
      const pqcMessage = Buffer.from(`${targetManifestRoot}:${sig.signedAtIso}:pqc`, "utf8");

      const classicalOk = verifySingleAlgorithmSignature(
        classicalMessage,
        authorized.publicKeyPem,
        sig.signatureHex,
        "ed25519"
      );
      const pqcOk = verifySingleAlgorithmSignature(
        pqcMessage,
        authorized.postQuantumPublicKeyPem,
        sig.postQuantumSignatureHex,
        "ml-dsa-65"
      );
      isSignatureValid = classicalOk && pqcOk;
    } else {
      const message = Buffer.from(`${targetManifestRoot}:${sig.signedAtIso}`, "utf8");
      isSignatureValid = verifySingleAlgorithmSignature(
        message,
        authorized.publicKeyPem,
        sig.signatureHex,
        expectedAlg
      );
    }

    if (isSignatureValid) {
      const quantumSafe = isQuantumSafeSignatureAlgorithm(expectedAlg);
      seenKeyIds.add(sig.keyId);
      verifiedSigners.push({
        keyId: authorized.keyId,
        role: authorized.role,
        identity: authorized.identity,
        algorithm: expectedAlg,
        quantumSafe,
      });
      verifiedRolesSet.add(authorized.role);
      if (quantumSafe) {
        postQuantumVerifiedCount += 1;
        pqcVerifiedRolesSet.add(authorized.role);
      }
    }
  }

  const validSignaturesCount = verifiedSigners.length;
  const effectiveVerifiedCount = policy.requirePostQuantum
    ? postQuantumVerifiedCount
    : validSignaturesCount;
  const effectiveRolesSet = policy.requirePostQuantum ? pqcVerifiedRolesSet : verifiedRolesSet;

  const quorumMet = effectiveVerifiedCount >= policy.requiredQuorum;

  const missingMandatoryRoles: ThresholdRole[] = [];
  if (policy.mandatoryRoles) {
    for (const mandatory of policy.mandatoryRoles) {
      if (!effectiveRolesSet.has(mandatory)) {
        missingMandatoryRoles.push(mandatory);
      }
    }
  }

  const mandatoryRolesSatisfied = missingMandatoryRoles.length === 0;
  const postQuantumPolicySatisfied = !policy.requirePostQuantum
    ? true
    : postQuantumVerifiedCount >= policy.requiredQuorum && mandatoryRolesSatisfied;
  const valid = quorumMet && mandatoryRolesSatisfied && postQuantumPolicySatisfied;

  return {
    policyId: policy.policyId,
    policyHash,
    targetManifestRoot,
    collectedSignaturesCount: signatures.length,
    validSignaturesCount,
    postQuantumVerifiedCount,
    postQuantumPolicySatisfied,
    verifiedSigners,
    verifiedRoles: Array.from(effectiveRolesSet).sort(),
    quorumMet,
    mandatoryRolesSatisfied,
    missingMandatoryRoles,
    valid,
    evaluationTimestamp: new Date().toISOString(),
  };
}
