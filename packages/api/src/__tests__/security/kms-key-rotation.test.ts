import {
  KeyRotationCoordinator,
  LocalPqcKmsProvider,
} from "../../infrastructure/security/kms-key-rotation";

jest.mock("../../config", () => ({
  config: {
    encryption: { key: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
    logging: { level: "error", samplingRate: 1 },
    nodeEnv: "test",
  },
}));

describe("KMS/HSM PQC Envelope Rotation Coordinator", () => {
  it("rotates tenant ML-KEM-768 envelopes across key versions and rejects cross-tenant records", async () => {
    const keyV1 = KeyRotationCoordinator.generateMlKemKeyPair("ml-kem-768");
    const keyV2 = KeyRotationCoordinator.generateMlKemKeyPair("ml-kem-768");

    const kms = new LocalPqcKmsProvider({
      activeKeyId: "kem_2026_v1",
      publicKeyPem: keyV1.publicKeyPem,
      privateKeyPem: keyV1.privateKeyPem,
    });

    const ctA = await kms.encryptForTenant("stripe-oauth-secret-a", "tenant_a", "oauth");
    const ctForeign = await kms.encryptForTenant("foreign-secret", "tenant_b", "oauth");

    // Promote v2 key as active
    kms.registerKeyVersion("kem_2026_v2", keyV2.publicKeyPem, keyV2.privateKeyPem, true);

    const report = await KeyRotationCoordinator.rotatePqcEnvelopeTenantBatch(
      "tenant_a",
      [
        { id: "rec_1", tenantId: "tenant_a", ciphertext: ctA, context: "oauth" },
        { id: "rec_evil", tenantId: "tenant_b", ciphertext: ctForeign, context: "oauth" },
      ],
      kms
    );

    expect(report.targetKeyId).toBe("kem_2026_v2");
    expect(report.rotatedCount).toBe(1);
    expect(report.failedIds).toEqual([{ id: "rec_evil", reason: "Tenant mismatch" }]);

    const rotatedPayload = JSON.parse(report.rotatedRecords[0]!.ciphertext);
    expect(rotatedPayload.kid).toBe("kem_2026_v2");
    await expect(
      kms.decryptForTenant(report.rotatedRecords[0]!.ciphertext, "tenant_a", "oauth")
    ).resolves.toBe("stripe-oauth-secret-a");
  });
});
