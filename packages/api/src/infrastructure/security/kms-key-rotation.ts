/**
 * KMS / HSM Envelope Key Provider & Tenant-Scoped Batch Key Rotation Coordinator
 *
 * Abstracts hardware-backed key management (AWS KMS, GCP Cloud KMS, HashiCorp Vault
 * Transit, or local FIPS 203/204 PQC enclave keys) and orchestrates zero-downtime
 * tenant-scoped re-encryption of stored credentials/tokens across key versions (`kid`).
 *
 * Security Invariants:
 * - Every rotation call requires explicit `tenantId` (enforces SECURITY_INVARIANTS.md INV-1).
 * - Cross-tenant ciphertexts fail GCM AAD authentication and are isolated as per-record errors.
 */

import crypto from "node:crypto";
import {
  decryptEnvelopePqc,
  encryptEnvelopePqc,
  rotateEncryptedRecord,
  type PqcKemAlgorithm,
} from "./encryption";

export interface KmsEnvelopeProvider {
  readonly providerName: string;
  getActiveKeyId(): string;
  encryptForTenant(plaintext: string, tenantId: string, context?: string): Promise<string>;
  decryptForTenant(ciphertext: string, tenantId: string, context?: string): Promise<string>;
}

/**
 * Local Post-Quantum KMS Provider backed by NIST FIPS 203 ML-KEM-768/1024 keypairs
 * (suitable for enclave/HSM-mounted PEM keys or deterministic enterprise testing).
 */
export class LocalPqcKmsProvider implements KmsEnvelopeProvider {
  readonly providerName = "local-pqc-ml-kem";
  private readonly keyRing: Map<string, { publicKeyPem: string; privateKeyPem: string }>;
  private activeKeyId: string;
  private readonly kemAlgorithm: PqcKemAlgorithm;

  constructor(params: {
    activeKeyId: string;
    publicKeyPem: string;
    privateKeyPem: string;
    kemAlgorithm?: PqcKemAlgorithm;
  }) {
    this.activeKeyId = params.activeKeyId;
    this.kemAlgorithm = params.kemAlgorithm ?? "ml-kem-768";
    this.keyRing = new Map([
      [
        params.activeKeyId,
        { publicKeyPem: params.publicKeyPem, privateKeyPem: params.privateKeyPem },
      ],
    ]);
  }

  registerKeyVersion(
    keyId: string,
    publicKeyPem: string,
    privateKeyPem: string,
    makeActive = true
  ): void {
    this.keyRing.set(keyId, { publicKeyPem, privateKeyPem });
    if (makeActive) {
      this.activeKeyId = keyId;
    }
  }

  getActiveKeyId(): string {
    return this.activeKeyId;
  }

  async encryptForTenant(plaintext: string, tenantId: string, context?: string): Promise<string> {
    if (!tenantId) {
      throw new Error("tenantId is required for KMS envelope encryption");
    }
    const active = this.keyRing.get(this.activeKeyId);
    if (!active) {
      throw new Error(`Active KMS key '${this.activeKeyId}' not registered`);
    }
    return encryptEnvelopePqc(plaintext, active.publicKeyPem, {
      tenantId,
      keyId: this.activeKeyId,
      context,
      kemAlgorithm: this.kemAlgorithm,
    });
  }

  async decryptForTenant(ciphertext: string, tenantId: string, context?: string): Promise<string> {
    if (!tenantId) {
      throw new Error("tenantId is required for KMS envelope decryption");
    }
    const parsed = JSON.parse(ciphertext) as { kid?: string };
    const keyEntry = parsed.kid ? this.keyRing.get(parsed.kid) : this.keyRing.get(this.activeKeyId);
    if (!keyEntry) {
      throw new Error(`KMS key version '${parsed.kid ?? "unknown"}' not found in keyring`);
    }
    return decryptEnvelopePqc(ciphertext, keyEntry.privateKeyPem, { tenantId, context });
  }
}

export interface RotatableSecretRecord {
  id: string;
  tenantId: string;
  ciphertext: string;
  context?: string;
}

export interface BatchRotationReport {
  tenantId: string;
  targetKeyId: string;
  totalProcessed: number;
  rotatedCount: number;
  failedIds: Array<{ id: string; reason: string }>;
  rotatedRecords: Array<{ id: string; ciphertext: string }>;
}

/**
 * Tenant-scoped zero-downtime key rotation coordinator for both v2 symmetric keyring
 * records and v3 ML-KEM-768 KMS envelopes.
 */
export class KeyRotationCoordinator {
  static rotateSymmetricTenantBatch(
    tenantId: string,
    records: RotatableSecretRecord[],
    targetKeyId: string
  ): BatchRotationReport {
    if (!tenantId) {
      throw new Error("tenantId is required for key rotation");
    }

    const rotatedRecords: Array<{ id: string; ciphertext: string }> = [];
    const failedIds: Array<{ id: string; reason: string }> = [];

    for (const rec of records) {
      if (rec.tenantId !== tenantId) {
        failedIds.push({ id: rec.id, reason: "Tenant mismatch" });
        continue;
      }
      try {
        const nextCiphertext = rotateEncryptedRecord(rec.ciphertext, {
          tenantId,
          context: rec.context,
          toKeyId: targetKeyId,
        });
        rotatedRecords.push({ id: rec.id, ciphertext: nextCiphertext });
      } catch (err) {
        failedIds.push({
          id: rec.id,
          reason: err instanceof Error ? err.message : "Rotation failed",
        });
      }
    }

    return {
      tenantId,
      targetKeyId,
      totalProcessed: records.length,
      rotatedCount: rotatedRecords.length,
      failedIds,
      rotatedRecords,
    };
  }

  static async rotatePqcEnvelopeTenantBatch(
    tenantId: string,
    records: RotatableSecretRecord[],
    kmsProvider: KmsEnvelopeProvider
  ): Promise<BatchRotationReport> {
    if (!tenantId) {
      throw new Error("tenantId is required for KMS key rotation");
    }

    const targetKeyId = kmsProvider.getActiveKeyId();
    const rotatedRecords: Array<{ id: string; ciphertext: string }> = [];
    const failedIds: Array<{ id: string; reason: string }> = [];

    for (const rec of records) {
      if (rec.tenantId !== tenantId) {
        failedIds.push({ id: rec.id, reason: "Tenant mismatch" });
        continue;
      }
      try {
        const plaintext = await kmsProvider.decryptForTenant(rec.ciphertext, tenantId, rec.context);
        const reEncrypted = await kmsProvider.encryptForTenant(plaintext, tenantId, rec.context);
        rotatedRecords.push({ id: rec.id, ciphertext: reEncrypted });
      } catch (err) {
        failedIds.push({
          id: rec.id,
          reason: err instanceof Error ? err.message : "KMS rotation failed",
        });
      }
    }

    return {
      tenantId,
      targetKeyId,
      totalProcessed: records.length,
      rotatedCount: rotatedRecords.length,
      failedIds,
      rotatedRecords,
    };
  }

  /**
   * Generate a fresh ML-KEM keypair for KMS rotation drills or enclave provisioning
   */
  static generateMlKemKeyPair(algorithm: PqcKemAlgorithm = "ml-kem-768"): {
    publicKeyPem: string;
    privateKeyPem: string;
  } {
    const kp = (
      crypto.generateKeyPairSync as unknown as (
        alg: string,
        opts: {
          publicKeyEncoding: { type: "spki"; format: "pem" };
          privateKeyEncoding: { type: "pkcs8"; format: "pem" };
        }
      ) => { publicKey: string; privateKey: string }
    )(algorithm, {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    return { publicKeyPem: kp.publicKey, privateKeyPem: kp.privateKey };
  }
}
