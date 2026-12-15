import { describe, it, expect } from "vitest";
import {
  buildAirGappedProofpackTarball,
  createTarGz,
  buildStandaloneVerifierScript,
} from "./airgapped.js";
import { generateHybridKeyPair, generatePqcKeyPair } from "../pqc.js";
import zlib from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

describe("AirGapped Proofpack Tarball Generator", () => {
  it("creates a valid compressed tar archive with USTAR headers", () => {
    const files = [
      { name: "test.txt", content: "hello settler air-gapped" },
      { name: "data.json", content: JSON.stringify({ a: 1 }) },
    ];

    const tarGz = createTarGz(files);
    expect(tarGz).toBeInstanceOf(Buffer);
    expect(tarGz.length).toBeGreaterThan(0);

    // Decompress with native zlib
    const tar = zlib.gunzipSync(tarGz);
    expect(tar.length).toBeGreaterThan(1024);

    // Verify USTAR magic at offset 257
    const magic = tar.subarray(257, 262).toString("utf8");
    expect(magic).toBe("ustar");
  });

  it("builds a full air-gapped bundle with manifest, proofs, standalone verifier, and auditor README", () => {
    const result = buildAirGappedProofpackTarball({
      executionId: "exec_audit_2026_test",
      tenantId: "tenant_sovereign_1",
      evidenceArtifacts: [
        {
          id: "art_1",
          artifactType: "source_snapshot",
          payloadHash: "a".repeat(64),
        },
      ],
    });

    expect(result.tarball).toBeInstanceOf(Buffer);
    expect(result.rootHash).toHaveLength(64);
    expect(result.manifest.execution_id).toBe("exec_audit_2026_test");
    expect(result.manifest.tenant_id).toBe("tenant_sovereign_1");
    expect(result.proofs.computed_root).toBe(result.rootHash);

    // Decompress and verify files in tar archive
    const tar = zlib.gunzipSync(result.tarball);
    const tarString = tar.toString("utf8");
    expect(tarString).toContain("manifest.json");
    expect(tarString).toContain("proofs.json");
    expect(tarString).toContain("standalone-verifier.js");
    expect(tarString).toContain("README_AUDITOR.md");
    expect(tarString).toContain("ZERO-DEFECT CRYPTOGRAPHIC ATTESTATION VERIFIED");

    // Verify RFC 6962 empty leaf alignment with crates/settler-kernel (sha256([0x00]))
    const nonInclusion = (result.proofs.non_inclusion_proofs as Array<Record<string, unknown>>)[0]!;
    expect(nonInclusion.terminal_empty_hash).toBe(
      "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d"
    );
    expect(result.proofs.merkle_tree_root).toMatch(/^[a-f0-9]{64}$/);
    expect(result.manifest.signature_suite).toBe("unsigned");
    expect(result.manifest.signature).toBeUndefined();
  });

  it("signs with Hybrid Ed25519+ML-DSA-65 and SLH-DSA archive seal and passes offline standalone-verifier.js execution", () => {
    const hybrid = generateHybridKeyPair();
    const slh = generatePqcKeyPair("slh-dsa-sha2-128s");

    const result = buildAirGappedProofpackTarball({
      executionId: "exec_pqc_airgap_2026",
      tenantId: "tenant_sovereign_pqc",
      evidenceArtifacts: [
        {
          id: "art_pqc_1",
          artifactType: "source_snapshot",
          payloadHash: "a".repeat(64),
        },
        {
          id: "art_pqc_2",
          artifactType: "target_snapshot",
          payloadHash: "b".repeat(64),
        },
      ],
      signingKeys: {
        keyId: "key_sovereign_2026",
        ed25519PrivateKeyPem: hybrid.classical.privateKeyPem,
        ed25519PublicKeyPem: hybrid.classical.publicKeyPem,
        mlDsaPrivateKeyPem: hybrid.postQuantum.privateKeyPem,
        mlDsaPublicKeyPem: hybrid.postQuantum.publicKeyPem,
        slhDsaPrivateKeyPem: slh.privateKeyPem,
        slhDsaPublicKeyPem: slh.publicKeyPem,
      },
    });

    expect(result.manifest.signature_suite).toBe("hybrid-ed25519-ml-dsa-65");
    expect(result.manifest.pqc_attestation).toBeDefined();
    expect(result.manifest.archive_seal).toBeDefined();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "settler-pqc-airgap-"));
    try {
      const manifestPath = path.join(tmpDir, "manifest.json");
      const proofsPath = path.join(tmpDir, "proofs.json");
      const verifierPath = path.join(tmpDir, "standalone-verifier.js");

      fs.writeFileSync(manifestPath, JSON.stringify(result.manifest, null, 2));
      fs.writeFileSync(proofsPath, JSON.stringify(result.proofs, null, 2));
      fs.writeFileSync(verifierPath, buildStandaloneVerifierScript());

      const stdout = execFileSync(process.execPath, [verifierPath, manifestPath, proofsPath], {
        encoding: "utf8",
      });
      expect(stdout).toContain(
        "Hybrid Ed25519 + ML-DSA-65 (FIPS 204) composite attestation verified"
      );
      expect(stdout).toContain("SLH-DSA (FIPS 205) hash-based archive seal verified");
      expect(stdout).toContain("ZERO-DEFECT CRYPTOGRAPHIC ATTESTATION VERIFIED");

      // Tampering with PQC signature half MUST fail offline verification
      const tamperedManifest = JSON.parse(JSON.stringify(result.manifest));
      const origHex: string = tamperedManifest.pqc_attestation.envelope.postQuantumSignatureHex;
      tamperedManifest.pqc_attestation.envelope.postQuantumSignatureHex =
        (origHex.startsWith("ff") ? "00" : "ff") + origHex.slice(2);
      fs.writeFileSync(manifestPath, JSON.stringify(tamperedManifest, null, 2));

      expect(() =>
        execFileSync(process.execPath, [verifierPath, manifestPath, proofsPath], {
          stdio: "pipe",
        })
      ).toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
