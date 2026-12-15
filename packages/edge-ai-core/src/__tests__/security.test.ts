import crypto from "node:crypto";
import {
  decrypt,
  encrypt,
  generateNodeKey,
  generatePIIToken,
  hashNodeKey,
  verifyNodeKey,
} from "../security";

describe("edge-ai-core authenticated encryption and keyed PII tokenization", () => {
  const hexKey = crypto.randomBytes(32).toString("hex");

  it("encrypts and decrypts with authenticated AES-256-GCM (12-byte nonce) and AAD", () => {
    const ct = encrypt("edge-model-weights-token", hexKey, "tenant:edge-1");
    expect(ct.startsWith("gcm2:")).toBe(true);
    expect(Buffer.from(ct.split(":")[1]!, "hex").length).toBe(12);

    expect(decrypt(ct, hexKey, "tenant:edge-1")).toBe("edge-model-weights-token");

    // Wrong AAD MUST fail GCM verification
    expect(() => decrypt(ct, hexKey, "tenant:edge-2")).toThrow();

    // Tampered ciphertext MUST fail GCM verification
    const parts = ct.split(":");
    parts[3] = (parts[3]!.startsWith("ff") ? "00" : "ff") + parts[3]!.slice(2);
    expect(() => decrypt(parts.join(":"), hexKey, "tenant:edge-1")).toThrow();
  });

  it("uses keyed HMAC-SHA384 for node keys and PII redaction tokens", () => {
    const key = generateNodeKey();
    const hashed = hashNodeKey(key, "pepper-1234567890");
    expect(hashed.startsWith("hmac-sha384:")).toBe(true);
    expect(verifyNodeKey(key, hashed, "pepper-1234567890")).toBe(true);
    expect(verifyNodeKey(key, hashed, "wrong-pepper-0000")).toBe(false);

    const tokenA = generatePIIToken("alice@acme.com", "email", "secret-key-a");
    const tokenB = generatePIIToken("alice@acme.com", "email", "secret-key-b");
    expect(tokenA).toMatch(/^\[REDACTED_EMAIL_[0-9a-f]{24}\]$/);
    expect(tokenA).not.toBe(tokenB);
  });
});
