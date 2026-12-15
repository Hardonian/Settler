import { describe, it, expect } from "vitest";
import { generatePqcKeyPair } from "./pqc.js";
import {
  anchorEpochRoot,
  createEpochAnchorReceipt,
  verifyEpochAnchorChain,
  verifyEpochAnchorReceipt,
} from "./transparency-anchor.js";

describe("External Transparency Log & Witness Epoch Anchoring", () => {
  it("creates, chains, and verifies PQC-witnessed SHA-384 epoch anchor receipts", () => {
    const witnessKey = generatePqcKeyPair("ml-dsa-65");

    const epoch1 = createEpochAnchorReceipt({
      tenantId: "tenant_sovereign",
      epochId: "2026-11",
      smtRootHex: "a".repeat(64),
      previousAnchorHash: null,
      provider: "sigstore-rekor",
      externalLogIndex: 901234,
      witnessSigningKey: {
        keyId: "witness_rekor_mldsa65",
        privateKeyPem: witnessKey.privateKeyPem,
        algorithm: "ml-dsa-65",
      },
    });

    const epoch2 = createEpochAnchorReceipt({
      tenantId: "tenant_sovereign",
      epochId: "2026-12",
      smtRootHex: "b".repeat(64),
      previousAnchorHash: epoch1.anchorLeafHash,
      provider: "sigstore-rekor",
      externalLogIndex: 901599,
      witnessSigningKey: {
        keyId: "witness_rekor_mldsa65",
        privateKeyPem: witnessKey.privateKeyPem,
        algorithm: "ml-dsa-65",
      },
    });

    const chainRes = verifyEpochAnchorChain([epoch1, epoch2], {
      tenantId: "tenant_sovereign",
      witnessPublicKeyPem: witnessKey.publicKeyPem,
      requireWitnessSignature: true,
    });
    expect(chainRes.valid).toBe(true);
    expect(chainRes.verifiedCount).toBe(2);
    expect(chainRes.chainHeadHash).toHaveLength(96); // SHA-384

    // Rejects cross-tenant replay
    const crossTenant = verifyEpochAnchorReceipt(epoch1, {
      expectedTenantId: "tenant_other",
      witnessPublicKeyPem: witnessKey.publicKeyPem,
    });
    expect(crossTenant.valid).toBe(false);

    // Rejects chain break / retroactive rewrite
    const brokenEpoch2 = {
      ...epoch2,
      payload: { ...epoch2.payload, smtRootHex: "c".repeat(64) },
    };
    const brokenRes = verifyEpochAnchorChain([epoch1, brokenEpoch2], {
      tenantId: "tenant_sovereign",
      witnessPublicKeyPem: witnessKey.publicKeyPem,
      requireWitnessSignature: true,
    });
    expect(brokenRes.valid).toBe(false);
  });

  it("submits epoch roots via pluggable WitnessAnchorTransport", async () => {
    const receipt = await anchorEpochRoot(
      {
        tenantId: "tenant_worm",
        epochId: "2026-12-close",
        smtRootHex: "d".repeat(64),
      },
      {
        provider: "worm-s3",
        submit: async () => ({
          externalLogIndex: 42,
          externalLogEntryId: "s3://settler-worm/tenant_worm/2026-12-close.json",
        }),
      }
    );

    expect(receipt.payload.provider).toBe("worm-s3");
    expect(receipt.payload.externalLogIndex).toBe(42);
    expect(verifyEpochAnchorReceipt(receipt, { expectedTenantId: "tenant_worm" }).valid).toBe(true);
  });
});
