import { generateKeyPairSync } from "node:crypto";
import {
  decrypt,
  decryptEnvelopePqc,
  encrypt,
  encryptEnvelopePqc,
} from "@/lib/security/encryption";

describe("web encryption v2 AAD + v3 ML-KEM-768 envelopes", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    process.env = {
      ...origEnv,
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    };
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it("encrypts v2 with 12-byte nonce and enforces tenant AAD binding", () => {
    const encrypted = encrypt("secret-oauth-token", {
      tenantId: "tenant_web_1",
      keyId: "k2",
      context: "shopify_oauth",
    });

    const parsed = JSON.parse(encrypted);
    expect(parsed.version).toBe(2);
    expect(parsed.kid).toBe("k2");
    expect(Buffer.from(parsed.iv, "hex").length).toBe(12);

    expect(decrypt(encrypted, { tenantId: "tenant_web_1", context: "shopify_oauth" })).toBe(
      "secret-oauth-token"
    );
    expect(() =>
      decrypt(encrypted, { tenantId: "tenant_web_2", context: "shopify_oauth" })
    ).toThrow();
  });

  it("encrypts and decrypts v3 ML-KEM-768 envelopes with cross-tenant isolation", () => {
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

    const envelope = encryptEnvelopePqc("pqc-web-connector-secret", kem.publicKey, {
      tenantId: "tenant_web_pqc",
      keyId: "kem_v1",
      context: "bank_feed",
    });

    expect(
      decryptEnvelopePqc(envelope, kem.privateKey, {
        tenantId: "tenant_web_pqc",
        context: "bank_feed",
      })
    ).toBe("pqc-web-connector-secret");

    expect(() =>
      decryptEnvelopePqc(envelope, kem.privateKey, {
        tenantId: "tenant_wrong",
        context: "bank_feed",
      })
    ).toThrow();
  });
});
