import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import {
  extractRawPublicKeyHex,
  generateHybridKeyPair,
  generateKemKeyPair,
  generatePqcKeyPair,
  isPqcAlgorithmSupported,
  isQuantumSafeSignatureAlgorithm,
  kemUnwrapKey,
  kemWrapKey,
  signArchiveSeal,
  signDetachedEnvelope,
  signHybrid,
  verifyArchiveSeal,
  verifyDetachedSignatureEnvelope,
  verifyHybrid,
} from "./pqc.js";
import { canonicalSha384, canonicalSha512 } from "./canonical-json.js";

describe("Post-Quantum Cryptography primitives (FIPS 203 / 204 / 205)", () => {
  it("reports native OpenSSL 3.5+ PQC support for ML-DSA, SLH-DSA, and ML-KEM", () => {
    expect(isPqcAlgorithmSupported("ml-dsa-65")).toBe(true);
    expect(isPqcAlgorithmSupported("ml-dsa-87")).toBe(true);
    expect(isPqcAlgorithmSupported("slh-dsa-sha2-128s")).toBe(true);
    expect(isPqcAlgorithmSupported("ml-kem-768")).toBe(true);
    expect(isPqcAlgorithmSupported("ml-kem-1024")).toBe(true);

    expect(isQuantumSafeSignatureAlgorithm("ed25519")).toBe(false);
    expect(isQuantumSafeSignatureAlgorithm("ml-dsa-65")).toBe(true);
    expect(isQuantumSafeSignatureAlgorithm("hybrid-ed25519-ml-dsa-65")).toBe(true);
    expect(isQuantumSafeSignatureAlgorithm("slh-dsa-sha2-128s")).toBe(true);
  });

  it("signs and verifies ML-DSA-65 detached envelopes and rejects tampering or domain replay", () => {
    const kp = generatePqcKeyPair("ml-dsa-65");
    const root = canonicalSha384({ runId: "run_pqc_01", amountMinorUnits: 420000 });
    expect(root).toHaveLength(96);

    const envelope = signDetachedEnvelope(
      "proofpack",
      root,
      kp.privateKeyPem,
      "key_mldsa_01",
      "ml-dsa-65"
    );

    const ok = verifyDetachedSignatureEnvelope("proofpack", root, envelope, kp.publicKeyPem);
    expect(ok.valid).toBe(true);
    expect(ok.quantumSafe).toBe(true);

    // Tampered payload
    const badMsg = verifyDetachedSignatureEnvelope(
      "proofpack",
      `${root}00`,
      envelope,
      kp.publicKeyPem
    );
    expect(badMsg.valid).toBe(false);

    // Cross-domain replay attack
    const badDomain = verifyDetachedSignatureEnvelope("threshold", root, envelope, kp.publicKeyPem);
    expect(badDomain.valid).toBe(false);
  });

  it("enforces strict AND composition for Hybrid Ed25519 + ML-DSA-65 signatures", () => {
    const hybrid = generateHybridKeyPair();
    const message = canonicalSha512({ epoch: "2026-12", ledgerRoot: "root_abc" });
    expect(message).toHaveLength(128);

    const envelope = signHybrid(
      "proofpack",
      message,
      {
        classicalPrivateKeyPem: hybrid.classical.privateKeyPem,
        postQuantumPrivateKeyPem: hybrid.postQuantum.privateKeyPem,
      },
      "key_hybrid_01"
    );

    const bundle = {
      algorithm: "hybrid-ed25519-ml-dsa-65" as const,
      classicalPublicKeyPem: hybrid.classical.publicKeyPem,
      postQuantumPublicKeyPem: hybrid.postQuantum.publicKeyPem,
    };

    const valid = verifyHybrid("proofpack", message, bundle, envelope);
    expect(valid.valid).toBe(true);
    expect(valid.classicalValid).toBe(true);
    expect(valid.postQuantumValid).toBe(true);

    // Corrupt classical signature only -> MUST fail
    const corruptedClassical = {
      ...envelope,
      classicalSignatureHex:
        (envelope.classicalSignatureHex!.startsWith("ff") ? "00" : "ff") +
        envelope.classicalSignatureHex!.slice(2),
    };
    const res1 = verifyHybrid("proofpack", message, bundle, corruptedClassical);
    expect(res1.valid).toBe(false);
    expect(res1.classicalValid).toBe(false);
    expect(res1.postQuantumValid).toBe(true);

    // Corrupt post-quantum signature only -> MUST fail
    const corruptedPqc = {
      ...envelope,
      postQuantumSignatureHex:
        (envelope.postQuantumSignatureHex!.startsWith("ff") ? "00" : "ff") +
        envelope.postQuantumSignatureHex!.slice(2),
    };
    const res2 = verifyHybrid("proofpack", message, bundle, corruptedPqc);
    expect(res2.valid).toBe(false);
    expect(res2.classicalValid).toBe(true);
    expect(res2.postQuantumValid).toBe(false);
  });

  it("creates and verifies stateless hash-based SLH-DSA-SHA2-128s archive seals", () => {
    const slh = generatePqcKeyPair("slh-dsa-sha2-128s");
    const rootHash = "48c781e97fd3557ea0722087a34c3098579d9bef56d76f41c5f96c46199631b5";

    const seal = signArchiveSeal(rootHash, slh.privateKeyPem, "key_archive_slh_01");
    expect(seal.algorithm).toBe("slh-dsa-sha2-128s");
    expect(verifyArchiveSeal(rootHash, slh.publicKeyPem, seal)).toBe(true);
    expect(verifyArchiveSeal(`${rootHash}1`, slh.publicKeyPem, seal)).toBe(false);
  });

  it("wraps and unwraps a 32-byte DEK via ML-KEM-768 with AAD enforcement", () => {
    const kem = generateKemKeyPair("ml-kem-768");
    const dek = crypto.randomBytes(32);
    const aad = Buffer.from("tenant:acme-corp|kid:kem-v1", "utf8");

    const wrapped = kemWrapKey(dek, kem.publicKeyPem, "ml-kem-768", aad);
    expect(wrapped.kemAlgorithm).toBe("ml-kem-768");
    expect(wrapped.kemCiphertextHex).toHaveLength(1088 * 2);

    const unwrapped = kemUnwrapKey(wrapped, kem.privateKeyPem, aad);
    expect(unwrapped.equals(dek)).toBe(true);

    // Cross-tenant AAD mismatch MUST throw
    expect(() =>
      kemUnwrapKey(wrapped, kem.privateKeyPem, Buffer.from("tenant:evil-corp|kid:kem-v1", "utf8"))
    ).toThrow();
  });

  it("extracts exact FIPS 204 / FIPS 205 raw public key lengths from SPKI PEM", () => {
    const mldsa = generatePqcKeyPair("ml-dsa-65");
    const slh = generatePqcKeyPair("slh-dsa-sha2-128s");

    const rawMlDsa = extractRawPublicKeyHex(mldsa.publicKeyPem);
    expect(rawMlDsa.algorithm).toBe("ml-dsa-65");
    expect(Buffer.from(rawMlDsa.rawPublicKeyHex, "hex").length).toBe(1952);

    const rawSlh = extractRawPublicKeyHex(slh.publicKeyPem);
    expect(rawSlh.algorithm).toBe("slh-dsa-sha2-128s");
    expect(Buffer.from(rawSlh.rawPublicKeyHex, "hex").length).toBe(32);
  });
});
