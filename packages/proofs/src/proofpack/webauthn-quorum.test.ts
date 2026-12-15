import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import {
  deriveManifestWebAuthnChallenge,
  verifyWebAuthnQuorumAssertion,
} from "./webauthn-quorum.js";

function buildMockWebAuthnAssertion(params: {
  rpId: string;
  origin: string;
  manifestRoot: string;
  flags: number;
  signCount: number;
  privateKeyPem: string;
  publicKeyPem: string;
}) {
  const rpIdHash = crypto.createHash("sha256").update(params.rpId, "utf8").digest();
  const flagsBuf = Buffer.from([params.flags]);
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(params.signCount, 0);
  const authData = Buffer.concat([rpIdHash, flagsBuf, counterBuf]);

  const clientDataJson = JSON.stringify({
    type: "webauthn.get",
    challenge: deriveManifestWebAuthnChallenge(params.manifestRoot),
    origin: params.origin,
  });
  const clientDataBuf = Buffer.from(clientDataJson, "utf8");
  const clientDataHash = crypto.createHash("sha256").update(clientDataBuf).digest();

  const keyObj = crypto.createPrivateKey(params.privateKeyPem);
  const alg = keyObj.asymmetricKeyType === "ed25519" ? null : "sha256";
  const sig = crypto.sign(alg, Buffer.concat([authData, clientDataHash]), keyObj);

  return {
    credentialId: "cred_yubikey_controller_01",
    role: "CONTROLLER" as const,
    identity: "controller@acme.com",
    authenticatorDataB64Url: authData.toString("base64url"),
    clientDataJsonB64Url: clientDataBuf.toString("base64url"),
    signatureB64Url: sig.toString("base64url"),
    publicKeyPem: params.publicKeyPem,
  };
}

describe("FIDO2 / WebAuthn Hardware Quorum Attestation", () => {
  const manifestRoot = "48c781e97fd3557ea0722087a34c3098579d9bef56d76f41c5f96c46199631b5";
  const kp = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  it("verifies hardware assertion with UP+UV flags and monotonic signCount", () => {
    const assertion = buildMockWebAuthnAssertion({
      rpId: "app.settler.io",
      origin: "https://app.settler.io",
      manifestRoot,
      flags: 0x05, // UP | UV
      signCount: 12,
      privateKeyPem: kp.privateKey,
      publicKeyPem: kp.publicKey,
    });

    const ok = verifyWebAuthnQuorumAssertion(assertion, {
      targetManifestRoot: manifestRoot,
      expectedRpId: "app.settler.io",
      expectedOrigin: "https://app.settler.io",
      previousSignCount: 11,
    });
    expect(ok.valid).toBe(true);
    expect(ok.userPresent).toBe(true);
    expect(ok.userVerified).toBe(true);
    expect(ok.signCount).toBe(12);

    // Cloned authenticator (non-increasing signCount) rejected
    const cloned = verifyWebAuthnQuorumAssertion(assertion, {
      targetManifestRoot: manifestRoot,
      expectedRpId: "app.settler.io",
      expectedOrigin: "https://app.settler.io",
      previousSignCount: 12,
    });
    expect(cloned.valid).toBe(false);
    expect(cloned.reason).toContain("cloned");

    // Wrong origin rejected
    const phishing = verifyWebAuthnQuorumAssertion(assertion, {
      targetManifestRoot: manifestRoot,
      expectedRpId: "app.settler.io",
      expectedOrigin: "https://evil.example.com",
    });
    expect(phishing.valid).toBe(false);
  });

  it("rejects assertions missing User Verification (UV) bit by default", () => {
    const assertion = buildMockWebAuthnAssertion({
      rpId: "app.settler.io",
      origin: "https://app.settler.io",
      manifestRoot,
      flags: 0x01, // UP only, no UV
      signCount: 1,
      privateKeyPem: kp.privateKey,
      publicKeyPem: kp.publicKey,
    });

    const res = verifyWebAuthnQuorumAssertion(assertion, {
      targetManifestRoot: manifestRoot,
      expectedRpId: "app.settler.io",
      expectedOrigin: "https://app.settler.io",
    });
    expect(res.valid).toBe(false);
    expect(res.reason).toContain("User Verification");
  });
});
