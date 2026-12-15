import { createHash, generateKeyPairSync } from "node:crypto";
import { buildProofpack, signProofpack, verifyProofpack } from "../lib/proof-engine";
import { canonicalHash } from "../lib/canonical-hash";

describe("CLI proof-engine post-quantum & HMAC-SHA384 signing", () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it("signs proofpacks with keyed HMAC-SHA384 by default and verifies them", () => {
    delete process.env.SETTLER_PQC_SIGNING_KEY_PEM;
    process.env.SETTLER_PROOF_SIGNING_KEY = "unit-test-hmac-key-256-bit-entropy";

    const pack = buildProofpack("exec_cli_hmac_01");
    expect(pack.signature.startsWith("hmac-sha384:")).toBe(true);
    expect(verifyProofpack(pack)).toEqual({ valid: true });

    // Tampered trace fails verification
    const tampered = { ...pack, input_hash: "0".repeat(64) };
    expect(verifyProofpack(tampered)).toEqual({ valid: false, reason: "signature_mismatch" });
  });

  it("signs and verifies proofpacks with ML-DSA-65 (FIPS 204) when PQC key is configured", () => {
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

    process.env.SETTLER_PQC_SIGNING_KEY_PEM = kp.privateKey;
    const pack = buildProofpack("exec_cli_mldsa_01");
    expect(pack.signature.startsWith("ml-dsa-65:")).toBe(true);

    expect(verifyProofpack(pack, { pqcPublicKeyPem: kp.publicKey })).toEqual({ valid: true });
    expect(verifyProofpack(pack)).toEqual({ valid: false, reason: "missing_pqc_public_key" });

    // Tampered payload rejected
    const tampered = { ...pack, policy_hash: "f".repeat(64) };
    expect(verifyProofpack(tampered, { pqcPublicKeyPem: kp.publicKey })).toEqual({
      valid: false,
      reason: "signature_mismatch",
    });
  });

  it("fails closed in production if no signing key is configured", () => {
    delete process.env.SETTLER_PQC_SIGNING_KEY_PEM;
    delete process.env.SETTLER_PROOF_SIGNING_KEY;
    delete process.env.REQUIEM_PROOF_KEY;
    process.env.NODE_ENV = "production";

    expect(() => buildProofpack("exec_cli_prod_nokey")).toThrow(/must be configured in production/);
  });

  it("remains backward-compatible verifying legacy blake2s256 proofpacks", () => {
    delete process.env.SETTLER_PQC_SIGNING_KEY_PEM;
    process.env.REQUIEM_PROOF_KEY = "legacy-key-123";

    const pack = buildProofpack("exec_cli_legacy_01");
    const unsigned = { ...pack } as Record<string, unknown>;
    delete unsigned.signature;
    const unsignedPack = unsigned as Omit<typeof pack, "signature">;
    const legacySig = createHash("blake2s256")
      .update(`${canonicalHash(unsignedPack)}:legacy-key-123`)
      .digest("hex");

    expect(verifyProofpack({ ...unsignedPack, signature: legacySig })).toEqual({ valid: true });
    expect(signProofpack(unsignedPack).startsWith("hmac-sha384:")).toBe(true);
  });
});
