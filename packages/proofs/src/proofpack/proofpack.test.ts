import { describe, it, expect } from "vitest";
import {
  computePackageHash,
  exportProofPackage,
  verifyProofIntegrity,
  ProofPackageExport,
} from "./index";
import { canonicalHash } from "../canonical-json.js";
import {
  generateHybridKeyPair,
  generatePqcKeyPair,
  signArchiveSeal,
  signDetachedEnvelope,
  signHybrid,
} from "../pqc.js";

describe("computePackageHash", () => {
  it("produces identical hashes regardless of when called (no timestamp dependency)", () => {
    const evidenceIds = ["ev-1", "ev-2", "ev-3"];
    const packageType = "run_summary";
    const scopeIds = ["run-abc", "run-def"];

    const hash1 = computePackageHash(evidenceIds, packageType, scopeIds);
    const hash2 = computePackageHash(evidenceIds, packageType, scopeIds);
    const hash3 = computePackageHash(evidenceIds, packageType, scopeIds);

    expect(hash1).toBe(hash2);
    expect(hash2).toBe(hash3);
    expect(hash1).toMatch(/^[a-f0-9]{64}$/);
  });

  it("produces different hashes for different evidence sets", () => {
    const hash1 = computePackageHash(["ev-1", "ev-2"], "run_summary", ["run-abc"]);
    const hash2 = computePackageHash(["ev-1", "ev-3"], "run_summary", ["run-abc"]);

    expect(hash1).not.toBe(hash2);
  });

  it("produces different hashes for different package types", () => {
    const hash1 = computePackageHash(["ev-1"], "run_summary", ["run-abc"]);
    const hash2 = computePackageHash(["ev-1"], "audit_export", ["run-abc"]);

    expect(hash1).not.toBe(hash2);
  });

  it("produces same hash regardless of input order (sorted internally)", () => {
    const hash1 = computePackageHash(["ev-3", "ev-1", "ev-2"], "run_summary", [
      "run-def",
      "run-abc",
    ]);
    const hash2 = computePackageHash(["ev-1", "ev-2", "ev-3"], "run_summary", [
      "run-abc",
      "run-def",
    ]);

    expect(hash1).toBe(hash2);
  });

  it("produces a known deterministic hash for specific inputs", () => {
    // This test ensures that the JSON serialization and hashing algorithm remain stable.
    // Hash corresponds to: {"evidenceIds":["ev-1","ev-2"],"packageType":"run_summary","scopeIds":["run-1"]}
    const hash = computePackageHash(["ev-2", "ev-1"], "run_summary", ["run-1"]);
    expect(hash).toBe("c92df386251339ea28ec9834322f6730c40a02523677247f1621384e0023aadc");
  });

  it("handles empty arrays gracefully and deterministically", () => {
    // Hash corresponds to: {"evidenceIds":[],"packageType":"run_summary","scopeIds":[]}
    const hash = computePackageHash([], "run_summary", []);
    expect(hash).toBe("f481a2496c98e538c0f38ca475eb0446f5bc195653353a8ab8390979aed6a9b6");
  });
});

describe("verifyProofIntegrity", () => {
  it("detects an invalid package hash", () => {
    const mockExport: any = {
      version: "1.0",
      exportedAt: "2023-01-01T00:00:00Z",
      package: {
        id: "pkg-1",
        type: "run_summary",
        key: "pkg-1-key",
        status: "final",
        scope: "run",
        scopeIds: ["run-1"],
        summary: {},
        packageHash: "invalid-hash",
        attestations: [],
      },
      evidence: [
        {
          id: "ev-1",
          payload: { data: "test" },
          payloadHash: "some-hash",
          degraded: false,
        },
      ],
      completeness: {},
      integrity: {
        packageHash: "invalid-hash",
        evidenceHashes: {},
        algorithm: "sha256",
      },
    };

    const result = verifyProofIntegrity(mockExport as ProofPackageExport);

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Package hash mismatch - evidence may have been tampered with");
  });
});

describe("verifyProofIntegrity", () => {
  const baseExport: ProofPackageExport = {
    version: "1.0",
    exportedAt: "2023-01-01T00:00:00Z",
    package: {
      id: "pkg-1",
      type: "run_summary",
      key: "run_summary::run::run-1::2023-01-01T00-00-00Z",
      status: "final",
      scope: "run",
      scopeIds: ["run-1"],
      summary: {
        artifactCount: 1,
        artifactTypes: { evidence: 1 },
        reliabilityRange: { min: 1, max: 1, avg: 1 },
        degradationSummary: { total: 0, byReason: {} },
        attestationSummary: { total: 0, byMethod: {} },
      },
      packageHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", // will be replaced
      attestations: [],
    },
    evidence: [
      {
        id: "ev-1",
        tenantId: "tenant-1",
        runId: "run-1",
        sourceId: "source-1",
        artifactType: "evidence",
        createdAt: "2023-01-01T00:00:00Z",
        payload: { key: "value" },
        payloadHash: "c0c99aeb69502b4d4dc9de2004de07d5b12da61bb08e70390a8819543df5e955", // will be replaced
        degraded: false,
        degradedReasons: [],
        attested: false,
      },
    ],
    completeness: {
      modelId: "model-1",
      expectedArtifacts: [],
      score: 1,
      isComplete: true,
      assessedAt: "2023-01-01T00:00:00Z",
    },
    integrity: {
      packageHash: "",
      evidenceHashes: {},
      algorithm: "sha256",
    },
  };

  it("returns invalid result with errors when package hash does not match", () => {
    // We compute a valid hash just so the evidence hash passes. Wait, evidence hash is checked later.
    // Actually verifyProofIntegrity verifies packageHash first, then evidence hash.
    // Let's create an invalid package hash.

    // Compute the evidence payload hash properly for our dummy payload
    const crypto = require("crypto");
    const payload = baseExport.evidence[0].payload;
    const sortedKeys = Object.keys(payload).sort();
    const evidenceHash = crypto
      .createHash("sha256")
      .update(JSON.stringify(payload, sortedKeys))
      .digest("hex");

    const invalidExport = JSON.parse(JSON.stringify(baseExport));
    invalidExport.evidence[0].payloadHash = evidenceHash;
    invalidExport.package.packageHash = "invalid-hash-12345";

    const result = verifyProofIntegrity(invalidExport);

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Package hash mismatch - evidence may have been tampered with");
  });

  it("returns valid result when package hash and evidence hashes match", () => {
    const crypto = require("crypto");

    // Compute evidence hash
    const payload = baseExport.evidence[0].payload;
    const sortedKeys = Object.keys(payload).sort();
    const evidenceHash = crypto
      .createHash("sha256")
      .update(JSON.stringify(payload, sortedKeys))
      .digest("hex");

    // Compute package hash
    const computedHash = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          evidenceIds: ["ev-1"],
          packageType: "run_summary",
          scopeIds: ["run-1"],
        })
      )
      .digest("hex");

    const validExport = JSON.parse(JSON.stringify(baseExport));
    validExport.evidence[0].payloadHash = evidenceHash;
    validExport.package.packageHash = computedHash;

    const result = verifyProofIntegrity(validExport);

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("preserves scopeIds through exportProofPackage so verifyProofIntegrity succeeds on round-trip", () => {
    const crypto = require("crypto");
    const payload = baseExport.evidence[0].payload;
    const sortedKeys = Object.keys(payload).sort();
    const evidenceHash = crypto
      .createHash("sha256")
      .update(JSON.stringify(payload, sortedKeys))
      .digest("hex");

    const scopeIds = ["run-alpha", "run-beta"];
    const packageHash = computePackageHash(["ev-1"], "run_summary", scopeIds);

    const exported = exportProofPackage(
      {
        id: "pkg-roundtrip",
        tenantId: "tenant-1",
        packageType: "run_summary",
        packageKey: "run_summary::run::run-alpha::2026-10-26",
        evidenceIds: ["ev-1"],
        scopeIds,
        summary: baseExport.package.summary,
        completeness: baseExport.completeness,
        packageHash,
        attested: true,
        attestations: [],
        status: "finalized",
        createdAt: "2026-10-26T00:00:00Z",
      },
      [
        {
          ...baseExport.evidence[0],
          payloadHash: evidenceHash,
        },
      ],
      baseExport.completeness
    );

    const result = verifyProofIntegrity(exported);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(exported.package.scopeIds).toEqual(scopeIds);
  });

  it("verifies hybrid Ed25519+ML-DSA-65 signatures, SLH-DSA archive seals, and SHA-384 commitments", () => {
    const hybrid = generateHybridKeyPair();
    const slh = generatePqcKeyPair("slh-dsa-sha2-128s");
    const classicalOnly = generatePqcKeyPair("ed25519");

    const scopeIds = ["run-pqc-1"];
    const evidencePayload = { ledger: "stripe-us", amountMinorUnits: 99500 };
    const evidenceHash = canonicalHash(evidencePayload, "sha384");
    const packageHash = computePackageHash(
      ["ev-1"],
      "reconciliation_certificate",
      scopeIds,
      "sha384"
    );

    const signatureEnvelope = signHybrid(
      "proofpack",
      packageHash,
      {
        classicalPrivateKeyPem: hybrid.classical.privateKeyPem,
        postQuantumPrivateKeyPem: hybrid.postQuantum.privateKeyPem,
      },
      "key_hybrid_cert_1"
    );
    const archiveSeal = signArchiveSeal(packageHash, slh.privateKeyPem, "key_slh_archive_1");

    const exported = exportProofPackage(
      {
        id: "pkg-pqc-1",
        tenantId: "tenant-1",
        packageType: "reconciliation_certificate",
        packageKey: "reconciliation_certificate::run::run-pqc-1::2026-12-14",
        evidenceIds: ["ev-1"],
        scopeIds,
        summary: baseExport.package.summary,
        completeness: baseExport.completeness,
        packageHash,
        hashAlgorithm: "sha384",
        signatureEnvelope,
        archiveSeal,
        attested: true,
        attestations: [],
        status: "finalized",
        createdAt: "2026-12-14T00:00:00Z",
      },
      [
        {
          ...baseExport.evidence[0],
          payload: evidencePayload,
          payloadHash: evidenceHash,
        },
      ],
      baseExport.completeness
    );

    expect(exported.version).toBe("2.0");
    expect(exported.integrity.algorithm).toBe("sha384");

    const verified = verifyProofIntegrity(exported, {
      verifierKey: {
        algorithm: "hybrid-ed25519-ml-dsa-65",
        classicalPublicKeyPem: hybrid.classical.publicKeyPem,
        postQuantumPublicKeyPem: hybrid.postQuantum.publicKeyPem,
      },
      archiveSealPublicKeyPem: slh.publicKeyPem,
      requireSignature: true,
      requirePostQuantum: true,
    });

    expect(verified.valid).toBe(true);
    expect(verified.signatureVerified).toBe(true);
    expect(verified.postQuantumVerified).toBe(true);
    expect(verified.archiveSealVerified).toBe(true);

    // Rejects classical-only Ed25519 envelope when requirePostQuantum is true
    const classicalExport = {
      ...exported,
      package: {
        ...exported.package,
        signatureEnvelope: signDetachedEnvelope(
          "proofpack",
          packageHash,
          classicalOnly.privateKeyPem,
          "key_ed25519_legacy",
          "ed25519"
        ),
        archiveSeal: undefined,
      },
    };
    const rejectedClassical = verifyProofIntegrity(classicalExport, {
      verifierKey: classicalOnly.publicKeyPem,
      requirePostQuantum: true,
    });
    expect(rejectedClassical.valid).toBe(false);
    expect(
      rejectedClassical.errors.some((e) => e.includes("Post-quantum signature required"))
    ).toBe(true);
  });
});
