import { describe, it, expect } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import {
  computePolicyHash,
  signThresholdManifest,
  signThresholdManifestHybrid,
  verifyThresholdAttestation,
  type ThresholdAttestationPolicy,
} from "./threshold-attestation.js";
import { generateHybridKeyPair, generatePqcKeyPair } from "../pqc.js";

describe("Threshold Attestation Service", () => {
  // Generate 3 test Ed25519 keypairs
  const controllerKey = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const cfoKey = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const auditorKey = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const policy: ThresholdAttestationPolicy = {
    policyId: "pol_month_end_close_v1",
    tenantId: "tenant_acme_corp",
    requiredQuorum: 2,
    mandatoryRoles: ["CONTROLLER"],
    authorizedSigners: [
      {
        keyId: "key_controller_01",
        publicKeyPem: controllerKey.publicKey,
        role: "CONTROLLER",
        identity: "sarah.controller@acme.com",
      },
      {
        keyId: "key_cfo_01",
        publicKeyPem: cfoKey.publicKey,
        role: "CFO",
        identity: "marcus.cfo@acme.com",
      },
      {
        keyId: "key_auditor_01",
        publicKeyPem: auditorKey.publicKey,
        role: "AUDITOR",
        identity: "lead.partner@big4audit.com",
      },
    ],
  };

  const targetRoot = "48c781e97fd3557ea0722087a34c3098579d9bef56d76f41c5f96c46199631b5";

  it("computes deterministic policy hash", () => {
    const hash1 = computePolicyHash(policy);
    const hash2 = computePolicyHash(policy);
    expect(hash1).toBe(hash2);
    expect(hash1).toMatch(/^[a-f0-9]{64}$/);
  });

  it("satisfies policy when quorum and mandatory role are met", () => {
    const sig1 = signThresholdManifest(targetRoot, controllerKey.privateKey, "key_controller_01");
    const sig2 = signThresholdManifest(targetRoot, auditorKey.privateKey, "key_auditor_01");

    const result = verifyThresholdAttestation(targetRoot, policy, [sig1, sig2]);

    expect(result.valid).toBe(true);
    expect(result.quorumMet).toBe(true);
    expect(result.mandatoryRolesSatisfied).toBe(true);
    expect(result.validSignaturesCount).toBe(2);
    expect(result.verifiedRoles).toEqual(["AUDITOR", "CONTROLLER"]);
    expect(result.missingMandatoryRoles).toHaveLength(0);
  });

  it("fails when quorum is met but mandatory role is missing", () => {
    // CFO + Auditor = 2 signers (quorum met), but CONTROLLER is missing
    const sig1 = signThresholdManifest(targetRoot, cfoKey.privateKey, "key_cfo_01");
    const sig2 = signThresholdManifest(targetRoot, auditorKey.privateKey, "key_auditor_01");

    const result = verifyThresholdAttestation(targetRoot, policy, [sig1, sig2]);

    expect(result.quorumMet).toBe(true);
    expect(result.mandatoryRolesSatisfied).toBe(false);
    expect(result.missingMandatoryRoles).toContain("CONTROLLER");
    expect(result.valid).toBe(false);
  });

  it("fails when quorum is not met", () => {
    // Only Controller signed = 1 of 2
    const sig1 = signThresholdManifest(targetRoot, controllerKey.privateKey, "key_controller_01");

    const result = verifyThresholdAttestation(targetRoot, policy, [sig1]);

    expect(result.quorumMet).toBe(false);
    expect(result.validSignaturesCount).toBe(1);
    expect(result.valid).toBe(false);
  });

  it("ignores duplicate signatures from the same keyId", () => {
    const sig1 = signThresholdManifest(targetRoot, controllerKey.privateKey, "key_controller_01");

    // Sending same signature twice shouldn't count as 2 signers
    const result = verifyThresholdAttestation(targetRoot, policy, [sig1, sig1]);

    expect(result.validSignaturesCount).toBe(1);
    expect(result.quorumMet).toBe(false);
    expect(result.valid).toBe(false);
  });

  it("rejects unauthorized keys and corrupted signatures", () => {
    const rogueKey = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const rogueSig = signThresholdManifest(targetRoot, rogueKey.privateKey, "key_rogue");
    const fakeSig = {
      keyId: "key_controller_01",
      signatureHex: "deadbeef0011223344",
      signedAtIso: new Date().toISOString(),
    };

    const result = verifyThresholdAttestation(targetRoot, policy, [rogueSig, fakeSig]);

    expect(result.validSignaturesCount).toBe(0);
    expect(result.valid).toBe(false);
  });

  it("enforces requirePostQuantum using Hybrid Ed25519+ML-DSA-65 and SLH-DSA signers", () => {
    const controllerHybrid = generateHybridKeyPair();
    const auditorSlh = generatePqcKeyPair("slh-dsa-sha2-128s");
    const classicalCfo = generatePqcKeyPair("ed25519");

    const pqcPolicy: ThresholdAttestationPolicy = {
      policyId: "pol_pqc_sox_close_v2",
      tenantId: "tenant_acme_corp",
      requiredQuorum: 2,
      mandatoryRoles: ["CONTROLLER", "AUDITOR"],
      requirePostQuantum: true,
      authorizedSigners: [
        {
          keyId: "key_controller_hybrid",
          publicKeyPem: controllerHybrid.classical.publicKeyPem,
          postQuantumPublicKeyPem: controllerHybrid.postQuantum.publicKeyPem,
          algorithm: "hybrid-ed25519-ml-dsa-65",
          role: "CONTROLLER",
          identity: "sarah.controller@acme.com",
        },
        {
          keyId: "key_auditor_slh",
          publicKeyPem: auditorSlh.publicKeyPem,
          algorithm: "slh-dsa-sha2-128s",
          role: "AUDITOR",
          identity: "partner@big4audit.com",
        },
        {
          keyId: "key_cfo_classical",
          publicKeyPem: classicalCfo.publicKeyPem,
          algorithm: "ed25519",
          role: "CFO",
          identity: "cfo@acme.com",
        },
      ],
    };

    const hybridSig = signThresholdManifestHybrid(
      targetRoot,
      {
        classicalPrivateKeyPem: controllerHybrid.classical.privateKeyPem,
        postQuantumPrivateKeyPem: controllerHybrid.postQuantum.privateKeyPem,
      },
      "key_controller_hybrid"
    );
    const classicalSig = signThresholdManifest(
      targetRoot,
      classicalCfo.privateKeyPem,
      "key_cfo_classical",
      undefined,
      "ed25519"
    );

    // Classical signature does NOT count toward PQC quorum when requirePostQuantum is true
    const insufficient = verifyThresholdAttestation(targetRoot, pqcPolicy, [
      hybridSig,
      classicalSig,
    ]);
    expect(insufficient.validSignaturesCount).toBe(2);
    expect(insufficient.postQuantumVerifiedCount).toBe(1);
    expect(insufficient.postQuantumPolicySatisfied).toBe(false);
    expect(insufficient.valid).toBe(false);

    // Hybrid Controller + SLH-DSA Auditor satisfies PQC quorum + mandatory roles
    const auditorSig = signThresholdManifest(
      targetRoot,
      auditorSlh.privateKeyPem,
      "key_auditor_slh",
      undefined,
      "slh-dsa-sha2-128s"
    );
    const passed = verifyThresholdAttestation(targetRoot, pqcPolicy, [hybridSig, auditorSig]);
    expect(passed.valid).toBe(true);
    expect(passed.postQuantumVerifiedCount).toBe(2);
    expect(passed.postQuantumPolicySatisfied).toBe(true);
    expect(passed.verifiedRoles).toEqual(["AUDITOR", "CONTROLLER"]);

    // Tampering with only the ML-DSA half of the hybrid signature MUST reject it
    const tamperedHybrid = {
      ...hybridSig,
      postQuantumSignatureHex:
        (hybridSig.postQuantumSignatureHex!.startsWith("aa") ? "bb" : "aa") +
        hybridSig.postQuantumSignatureHex!.slice(2),
    };
    const rejected = verifyThresholdAttestation(targetRoot, pqcPolicy, [
      tamperedHybrid,
      auditorSig,
    ]);
    expect(rejected.valid).toBe(false);
    expect(rejected.postQuantumVerifiedCount).toBe(1);
  });
});
