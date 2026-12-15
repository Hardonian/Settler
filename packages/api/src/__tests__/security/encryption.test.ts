/**
 * Encryption Tests
 * Tests for encryption/decryption edge cases and backward compatibility
 */

import { createCipheriv, generateKeyPairSync, randomBytes, scryptSync } from "crypto";
import {
  encrypt,
  decrypt,
  encryptEnvelopePqc,
  decryptEnvelopePqc,
  rotateEncryptedRecord,
} from "../../infrastructure/security/encryption";
import { SecretsManager } from "../../infrastructure/security/SecretsManager";
import * as configModule from "../../config";

// Mock SecretsManager
jest.mock("../../infrastructure/security/SecretsManager");
jest.mock("../../config", () => ({
  config: {
    encryption: {
      key: "test-encryption-key-32-bytes-long!!",
    },
    logging: {
      level: "info",
      samplingRate: 1,
    },
    nodeEnv: "test",
  },
}));

const mockSecretsManager = SecretsManager as jest.Mocked<typeof SecretsManager>;

describe("Encryption", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSecretsManager.getSecret.mockReturnValue(undefined);
  });

  describe("encrypt", () => {
    it("should encrypt data successfully", () => {
      const plaintext = "sensitive-data-123";
      const encrypted = encrypt(plaintext);

      expect(encrypted).toBeTruthy();
      expect(encrypted).not.toBe(plaintext);
      expect(() => JSON.parse(encrypted)).not.toThrow();
    });

    it("should use SecretsManager when available", () => {
      mockSecretsManager.getSecret.mockReturnValue(
        "hex-encoded-key-64-chars-long-for-testing-purposes-12345678901234567890"
      );

      const plaintext = "test-data";
      encrypt(plaintext);

      expect(mockSecretsManager.getSecret).toHaveBeenCalledWith("ENCRYPTION_KEY");
    });

    it("should fallback to config when SecretsManager unavailable", () => {
      mockSecretsManager.getSecret.mockReturnValue(undefined);

      const plaintext = "test-data";
      const encrypted = encrypt(plaintext);

      expect(encrypted).toBeTruthy();
      // Should still work with config fallback
    });

    it("should handle hex-encoded keys", () => {
      const hexKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      mockSecretsManager.getSecret.mockReturnValue(hexKey);

      const plaintext = "test-data";
      const encrypted = encrypt(plaintext);

      expect(encrypted).toBeTruthy();
    });

    it("should handle raw string keys", () => {
      const rawKey = "my-secret-key-that-is-exactly-32-bytes!!";
      mockSecretsManager.getSecret.mockReturnValue(rawKey);

      const plaintext = "test-data";
      const encrypted = encrypt(plaintext);

      expect(encrypted).toBeTruthy();
    });

    it("should handle short keys by deriving", () => {
      const shortKey = "short";
      mockSecretsManager.getSecret.mockReturnValue(shortKey);

      const plaintext = "test-data";
      const encrypted = encrypt(plaintext);

      expect(encrypted).toBeTruthy();
    });
  });

  describe("decrypt", () => {
    it("should decrypt data successfully", () => {
      const plaintext = "sensitive-data-123";
      const encrypted = encrypt(plaintext);
      const decrypted = decrypt(encrypted);

      expect(decrypted).toBe(plaintext);
    });

    it("should handle new JSON format", () => {
      const plaintext = "test-data";
      const encrypted = encrypt(plaintext);
      const parsed = JSON.parse(encrypted);

      expect(parsed).toHaveProperty("iv");
      expect(parsed).toHaveProperty("encrypted");
      expect(parsed).toHaveProperty("authTag");

      const decrypted = decrypt(encrypted);
      expect(decrypted).toBe(plaintext);
    });

    it("should handle legacy base64 format", () => {
      // Create legacy format encrypted data
      const key = scryptSync("test-key", "salt", 32);
      const iv = randomBytes(16);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const salt = randomBytes(64);

      cipher.setAAD(salt);
      let encrypted = cipher.update("legacy-data", "utf8");
      encrypted = Buffer.concat([encrypted, cipher.final()]);
      const authTag = cipher.getAuthTag();

      const legacyFormat = Buffer.concat([salt, iv, authTag, encrypted]).toString("base64");

      // Mock the key retrieval
      mockSecretsManager.getSecret.mockReturnValue("test-key");

      const decrypted = decrypt(legacyFormat);
      expect(decrypted).toBe("legacy-data");
    });

    it("should throw error on invalid encrypted data", () => {
      expect(() => decrypt("invalid-data")).toThrow();
    });

    it("should throw error on tampered data", () => {
      const plaintext = "test-data";
      const encrypted = encrypt(plaintext);
      const tampered = encrypted.replace("a", "b");

      expect(() => decrypt(tampered)).toThrow();
    });

    it("should throw error when key is missing", () => {
      mockSecretsManager.getSecret.mockReturnValue(undefined);
      // Also need to mock config to return undefined
      const originalKey = configModule.config.encryption.key;
      configModule.config.encryption.key = undefined as unknown as string;

      expect(() => encrypt("test-data")).toThrow("Encryption key");
      configModule.config.encryption.key = originalKey;
    });

    it("should handle empty string", () => {
      const plaintext = "";
      const encrypted = encrypt(plaintext);
      const decrypted = decrypt(encrypted);

      expect(decrypted).toBe(plaintext);
    });

    it("should handle special characters", () => {
      const plaintext = "!@#$%^&*()_+-=[]{}|;:,.<>?";
      const encrypted = encrypt(plaintext);
      const decrypted = decrypt(encrypted);

      expect(decrypted).toBe(plaintext);
    });

    it("should handle unicode characters", () => {
      const plaintext = "测试数据 🚀 émojis";
      const encrypted = encrypt(plaintext);
      const decrypted = decrypt(encrypted);

      expect(decrypted).toBe(plaintext);
    });

    it("should handle large data", () => {
      const plaintext = "x".repeat(10000);
      const encrypted = encrypt(plaintext);
      const decrypted = decrypt(encrypted);

      expect(decrypted).toBe(plaintext);
    });
  });

  describe("round-trip compatibility", () => {
    it("should maintain compatibility across different key formats", () => {
      const testCases = [
        {
          key: "hex-encoded-key-64-chars-long-for-testing-purposes-12345678901234567890",
          format: "hex",
        },
        { key: "raw-string-key-exactly-32-bytes-long!!", format: "raw" },
        { key: "short", format: "derived" },
      ];

      testCases.forEach(({ key, format }) => {
        mockSecretsManager.getSecret.mockReturnValue(key);
        const plaintext = `test-data-${format}`;
        const encrypted = encrypt(plaintext);
        const decrypted = decrypt(encrypted);

        expect(decrypted).toBe(plaintext);
      });
    });
  });

  describe("v2 tenant-bound AAD, key rotation, and v3 ML-KEM-768 PQC envelopes", () => {
    it("uses 12-byte GCM nonces and rejects cross-tenant ciphertext transplant", () => {
      const ciphertext = encrypt("oauth-refresh-secret", "ENCRYPTION_KEY", {
        tenantId: "tenant_alpha",
        keyId: "k2026",
        context: "stripe_oauth",
      });
      const parsed = JSON.parse(ciphertext);
      expect(parsed.version).toBe(2);
      expect(parsed.kid).toBe("k2026");
      expect(Buffer.from(parsed.iv, "hex").length).toBe(12);
      expect(parsed.tenantBound).toBe(true);

      // Matching tenant + context succeeds
      expect(
        decrypt(ciphertext, "ENCRYPTION_KEY", {
          tenantId: "tenant_alpha",
          context: "stripe_oauth",
        })
      ).toBe("oauth-refresh-secret");

      // Wrong tenant MUST fail GCM AAD authentication
      expect(() =>
        decrypt(ciphertext, "ENCRYPTION_KEY", {
          tenantId: "tenant_beta",
          context: "stripe_oauth",
        })
      ).toThrow();

      // Missing tenant context MUST fail
      expect(() => decrypt(ciphertext, "ENCRYPTION_KEY")).toThrow(/Tenant context is required/);
    });

    it("rotates ciphertext from key v1 to key v2 via keyring", () => {
      const keyring = JSON.stringify({
        v1: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        v2: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
      });
      mockSecretsManager.getSecret.mockImplementation((name: string) =>
        name === "ENCRYPTION_KEYS_JSON" ? keyring : undefined
      );

      const original = encrypt("connector-secret", "ENCRYPTION_KEY", {
        tenantId: "tenant_rotate",
        keyId: "v1",
      });
      const rotated = rotateEncryptedRecord(original, {
        tenantId: "tenant_rotate",
        toKeyId: "v2",
      });

      expect(JSON.parse(rotated).kid).toBe("v2");
      expect(decrypt(rotated, "ENCRYPTION_KEY", { tenantId: "tenant_rotate" })).toBe(
        "connector-secret"
      );
    });

    it("encrypts and decrypts v3 ML-KEM-768 post-quantum envelopes with tenant AAD enforcement", () => {
      const kem = (
        generateKeyPairSync as unknown as (
          alg: string,
          opts: {
            publicKeyEncoding: { type: "spki"; format: "pem" };
            privateKeyEncoding: { type: "pkcs8"; format: "pem" };
          }
        ) => { publicKey: string; privateKey: string }
      )("ml-kem-768", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      const envelope = encryptEnvelopePqc("quantum-safe-ledger-key", kem.publicKey, {
        tenantId: "tenant_pqc_1",
        keyId: "kem_2026_q4",
        context: "erp_credentials",
        kemAlgorithm: "ml-kem-768",
      });

      const parsed = JSON.parse(envelope);
      expect(parsed.version).toBe(3);
      expect(parsed.kemAlgorithm).toBe("ml-kem-768");

      expect(
        decryptEnvelopePqc(envelope, kem.privateKey, {
          tenantId: "tenant_pqc_1",
          context: "erp_credentials",
        })
      ).toBe("quantum-safe-ledger-key");

      // Cross-tenant decryption MUST throw
      expect(() =>
        decryptEnvelopePqc(envelope, kem.privateKey, {
          tenantId: "tenant_attacker",
          context: "erp_credentials",
        })
      ).toThrow();
    });
  });
});
