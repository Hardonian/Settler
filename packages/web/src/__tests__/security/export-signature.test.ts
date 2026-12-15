import { generateKeyPairSync } from "node:crypto";
import { signExportPayload, verifyExportPayload } from "@/lib/security/export-signature";

describe("export signature controls", () => {
  const original = process.env.EXPORT_SIGNING_KEY;
  const originalPqc = process.env.EXPORT_PQC_SIGNING_KEY_PEM;

  afterEach(() => {
    if (original === undefined) delete process.env.EXPORT_SIGNING_KEY;
    else process.env.EXPORT_SIGNING_KEY = original;
    if (originalPqc === undefined) delete process.env.EXPORT_PQC_SIGNING_KEY_PEM;
    else process.env.EXPORT_PQC_SIGNING_KEY_PEM = originalPqc;
  });

  it("requires signing key", () => {
    delete process.env.EXPORT_SIGNING_KEY;
    delete process.env.EXPORT_PQC_SIGNING_KEY_PEM;
    expect(() => signExportPayload("payload")).toThrow("EXPORT_SIGNING_KEY is required");
  });

  it("returns deterministic signature for same payload and verifies it", () => {
    delete process.env.EXPORT_PQC_SIGNING_KEY_PEM;
    process.env.EXPORT_SIGNING_KEY = "test-signing-key";

    const first = signExportPayload("export-data");
    const second = signExportPayload("export-data");

    expect(first.signature).toBe(second.signature);
    expect(first.algorithm).toBe("hmac-sha256");
    expect(verifyExportPayload("export-data", first.signature, "hmac-sha256")).toBe(true);
    expect(verifyExportPayload("tampered", first.signature, "hmac-sha256")).toBe(false);
  });

  it("signs and verifies exports with NIST FIPS 204 ML-DSA-65 when PQC key is configured", () => {
    const kp = (
      generateKeyPairSync as unknown as (
        alg: string,
        opts: {
          publicKeyEncoding: { type: "spki"; format: "pem" };
          privateKeyEncoding: { type: "pkcs8"; format: "pem" };
        }
      ) => { publicKey: string; privateKey: string }
    )("ml-dsa-65", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    process.env.EXPORT_PQC_SIGNING_KEY_PEM = kp.privateKey;
    const signed = signExportPayload("sox404-ledger-export");
    expect(signed.algorithm).toBe("ml-dsa-65");
    expect(signed.quantumSafe).toBe(true);
    expect(
      verifyExportPayload("sox404-ledger-export", signed.signature, "ml-dsa-65", {
        pqcPublicKeyPem: kp.publicKey,
      })
    ).toBe(true);
    expect(
      verifyExportPayload("tampered-export", signed.signature, "ml-dsa-65", {
        pqcPublicKeyPem: kp.publicKey,
      })
    ).toBe(false);
  });
});
