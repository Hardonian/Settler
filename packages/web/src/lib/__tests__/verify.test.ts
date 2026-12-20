import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  verifyBundle,
  verifyManifestNative,
  hashHex,
  sha256Hex,
  loadVerifier,
  verifySmt,
  verifyPqcSignature,
} from "../verify.node";
import type { EvidenceManifest, NamedFile, SmtProof } from "../../types/verification";

describe("Web Proofpack Verifier", () => {
  const encoder = new TextEncoder();
  const fileAContent = encoder.encode('{"left_record":"101","amount":5000}');
  const fileBContent = encoder.encode('{"right_record":"101","amount":5000}');

  let hashA: string;
  let hashB: string;

  beforeAll(async () => {
    hashA = await sha256Hex(fileAContent);
    hashB = await sha256Hex(fileBContent);
  });

  const getValidManifest = (): EvidenceManifest => ({
    input_hashes: { left: hashA, right: hashB },
    ruleset_hash: "ruleset-hash-001",
    output_hashes: { result: "result-hash-001" },
    files: [
      { path: "records-left.json", sha256: hashA, role: "input" },
      { path: "records-right.json", sha256: hashB, role: "input" },
    ],
    kernel_version: "1.6.0",
    deterministic_statement: "Deterministic outputs verified",
    schema_version: "v1",
  });

  const getFiles = (): NamedFile[] => [
    { path: "records-left.json", bytes: Array.from(fileAContent) },
    { path: "records-right.json", bytes: Array.from(fileBContent) },
  ];

  it("loads and executes settler-verify-wasm WebAssembly module directly", async () => {
    const verifier = await loadVerifier();
    expect(verifier).not.toBeNull();
    expect(typeof verifier?.verify_manifest).toBe("function");

    const manifest = getValidManifest();
    const files = getFiles();
    const rawResult = verifier?.verify_manifest(JSON.stringify(manifest), JSON.stringify(files));
    expect(rawResult).toBeDefined();

    const parsed = JSON.parse(rawResult!);
    expect(parsed.success).toBe(true);
    expect(parsed.mismatches).toHaveLength(0);
    expect(parsed.error).toBeNull();
  });

  it("verifies a valid evidence manifest with 100% cryptographic integrity", async () => {
    const manifest = getValidManifest();
    const files = getFiles();

    const result = await verifyBundle(manifest, files);
    expect(result).not.toBeNull();
    expect(result?.success).toBe(true);
    expect(result?.mismatches).toHaveLength(0);
  });

  it("detects tampered file contents and reports Hash mismatch", async () => {
    const manifest = getValidManifest();
    const tamperedFiles: NamedFile[] = [
      { path: "records-left.json", bytes: Array.from(encoder.encode('{"tampered":true}')) },
      { path: "records-right.json", bytes: Array.from(fileBContent) },
    ];

    const result = await verifyManifestNative(manifest, tamperedFiles);
    expect(result.success).toBe(false);
    expect(result.mismatches).toHaveLength(1);
    expect(result.mismatches[0]?.path).toBe("records-left.json");
    expect(result.mismatches[0]?.reason).toBe("Hash mismatch");
  });

  it("detects missing files declared in manifest", async () => {
    const manifest = getValidManifest();
    const incompleteFiles: NamedFile[] = [
      { path: "records-left.json", bytes: Array.from(fileAContent) },
    ];

    const result = await verifyManifestNative(manifest, incompleteFiles);
    expect(result.success).toBe(false);
    expect(result.mismatches).toHaveLength(1);
    expect(result.mismatches[0]?.path).toBe("records-right.json");
    expect(result.mismatches[0]?.reason).toBe("Missing file");
  });

  it("detects undeclared unexpected files in bundle", async () => {
    const manifest = getValidManifest();
    const extraFiles: NamedFile[] = [
      ...getFiles(),
      { path: "unauthorized-extra.txt", bytes: Array.from(encoder.encode("extra payload")) },
    ];

    const result = await verifyManifestNative(manifest, extraFiles);
    expect(result.success).toBe(false);
    expect(result.mismatches).toHaveLength(1);
    expect(result.mismatches[0]?.path).toBe("unauthorized-extra.txt");
    expect(result.mismatches[0]?.reason).toBe("Unexpected file");
  });

  // Canonical domain-separated single-leaf SMT proof matching crates/settler-kernel/src/smt.rs
  // (0x00 domain separator for leaves/empty leaf, 0x01 for internal nodes).
  const buildSingleLeafSmtProof = (keyHex: string, valueHex: string): SmtProof => {
    const SMT_DEPTH = 256;
    const hashLeaf = (key: Buffer, val: Buffer): Buffer =>
      createHash("sha256")
        .update(Buffer.from([0x00]))
        .update(key)
        .update(val)
        .digest();
    const hashEmptyLeaf = (): Buffer =>
      createHash("sha256")
        .update(Buffer.from([0x00]))
        .digest();
    const hashNodes = (left: Buffer, right: Buffer): Buffer =>
      createHash("sha256")
        .update(Buffer.from([0x01]))
        .update(left)
        .update(right)
        .digest();

    const emptyHashes: Buffer[] = new Array(SMT_DEPTH + 1);
    emptyHashes[SMT_DEPTH] = hashEmptyLeaf();
    for (let d = SMT_DEPTH - 1; d >= 0; d -= 1) {
      emptyHashes[d] = hashNodes(emptyHashes[d + 1]!, emptyHashes[d + 1]!);
    }

    const keyBytes = Buffer.from(keyHex, "hex");
    const valBytes = Buffer.from(valueHex, "hex");
    const siblingsHex: string[] = [];
    let current = hashLeaf(keyBytes, valBytes);

    for (let depthRev = 0; depthRev < SMT_DEPTH; depthRev += 1) {
      const depth = SMT_DEPTH - 1 - depthRev;
      const sibling = emptyHashes[depth + 1]!;
      siblingsHex.push(sibling.toString("hex"));
      const byteIdx = Math.floor(depth / 8);
      const bitIdx = 7 - (depth % 8);
      const bit = (keyBytes[byteIdx]! >> bitIdx) & 1;
      current = bit === 0 ? hashNodes(current, sibling) : hashNodes(sibling, current);
    }

    return {
      key_hex: keyHex,
      value_hex: valueHex,
      siblings_hex: siblingsHex,
      root_hex: current.toString("hex"),
      is_inclusion: true,
    };
  };

  const validSmtProof: SmtProof = buildSingleLeafSmtProof(
    "4ceb7f155eb114f39542cd37e6550a4ff12bb1a3b20456b8ff9bc283fabdd4f5",
    "7b53ba5f1611ae30f4be7b5d2fd4f94b0474c2cf8d5093f92061b474e04db2dd"
  );

  it("verifies Sparse Merkle Tree (SMT) inclusion proofs via WASM", async () => {
    const result = await verifySmt(validSmtProof);
    expect(result.valid).toBe(true);
    expect(result.computed_root).toBe(validSmtProof.root_hex);
    expect(result.expected_root).toBe(validSmtProof.root_hex);
    expect(result.is_non_inclusion).toBe(false);
    expect(result.error).toBeNull();
  });

  it("detects tampered Sparse Merkle Tree (SMT) proofs via WASM", async () => {
    const tamperedProof: SmtProof = {
      ...validSmtProof,
      value_hex: "0000000000000000000000000000000000000000000000000000000000000000",
    };

    const result = await verifySmt(tamperedProof);
    expect(result.valid).toBe(false);
    expect(result.computed_root).not.toBe(tamperedProof.root_hex);
    expect(result.error).toBeDefined();
  });

  it("verifies crypto-agile v2 SHA-384 manifests and detects digest mismatches", async () => {
    const sha384A = await hashHex(fileAContent, "sha384");
    const sha384B = await hashHex(fileBContent, "sha384");

    const v2Manifest: EvidenceManifest = {
      input_hashes: { left: sha384A, right: sha384B },
      ruleset_hash: "ruleset-sha384",
      output_hashes: { result: "result-sha384" },
      files: [
        { path: "records-left.json", sha256: hashA, digest: sha384A, role: "input" },
        { path: "records-right.json", sha256: hashB, digest: sha384B, role: "input" },
      ],
      kernel_version: "0.2.0",
      deterministic_statement: "Deterministic outputs verified",
      schema_version: "v2",
      hash_algorithm: "sha384",
    };

    const ok = await verifyManifestNative(v2Manifest, getFiles());
    expect(ok.success).toBe(true);

    const badDigestManifest: EvidenceManifest = {
      ...v2Manifest,
      files: [
        { path: "records-left.json", sha256: hashA, digest: "0".repeat(96), role: "input" },
        { path: "records-right.json", sha256: hashB, digest: sha384B, role: "input" },
      ],
    };
    const bad = await verifyManifestNative(badDigestManifest, getFiles());
    expect(bad.success).toBe(false);
    expect(bad.mismatches[0]?.reason).toContain("Crypto-agile sha384 digest mismatch");
  });

  it("verifies NIST FIPS 204 ML-DSA-65 and FIPS 205 SLH-DSA-SHA2-128s signatures", async () => {
    const gen = generateKeyPairSync as unknown as (alg: string) => {
      publicKey: { export: (opts: { type: "spki"; format: "der" }) => Buffer };
      privateKey: unknown;
    };

    for (const alg of ["ml-dsa-65", "slh-dsa-sha2-128s"] as const) {
      const kp = gen(alg);
      const spkiHex = kp.publicKey.export({ type: "spki", format: "der" }).toString("hex");
      const msg = "settler:pqc:verify:test";
      const sigHex = sign(null, Buffer.from(msg, "utf8"), kp.privateKey as never).toString("hex");

      const ok = await verifyPqcSignature({
        algorithm: alg,
        public_key_hex: spkiHex,
        signature_hex: sigHex,
        message: msg,
      });
      expect(ok.valid).toBe(true);
      expect(ok.quantum_safe).toBe(true);

      const bad = await verifyPqcSignature({
        algorithm: alg,
        public_key_hex: spkiHex,
        signature_hex: sigHex,
        message: "tampered-message",
      });
      expect(bad.valid).toBe(false);
    }
  });
});
