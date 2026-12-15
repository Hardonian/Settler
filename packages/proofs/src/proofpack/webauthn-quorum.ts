/**
 * FIDO2 / WebAuthn Hardware Attestation Verifier for Threshold Quorum Signers
 *
 * Verifies hardware security key (YubiKey / Passkey / Platform Authenticator)
 * WebAuthn `get` assertions bound to a Settler manifest root challenge so
 * high-privilege roles (CONTROLLER, CFO, AUDITOR) prove physical presence (UP)
 * and user verification (UV) alongside post-quantum cryptographic seals.
 */

import crypto from "node:crypto";
import type { ThresholdRole } from "./threshold-attestation.js";

export interface WebAuthnAssertionInput {
  credentialId: string;
  role: ThresholdRole;
  identity: string;
  /** Base64url-encoded authenticatorData (>= 37 bytes) */
  authenticatorDataB64Url: string;
  /** Base64url-encoded clientDataJSON */
  clientDataJsonB64Url: string;
  /** Base64url-encoded DER/raw signature from authenticator */
  signatureB64Url: string;
  /** Registered PEM SPKI public key (ECDSA P-256 / Ed25519 / ML-DSA-65) */
  publicKeyPem: string;
}

export interface WebAuthnVerifyOptions {
  /** Expected target manifest root (challenge must equal base64url(sha256("settler:webauthn:" + root))) */
  targetManifestRoot: string;
  /** Relying party ID (e.g. "app.settler.io") */
  expectedRpId: string;
  /** Expected origin (e.g. "https://app.settler.io") */
  expectedOrigin: string;
  /** Require User Verification (UV bit 0x04) — defaults to true for financial sign-off */
  requireUserVerification?: boolean;
  /** Previously recorded monotonic signCount for clone detection */
  previousSignCount?: number;
}

export interface WebAuthnVerificationOutcome {
  valid: boolean;
  credentialId: string;
  role: ThresholdRole;
  identity: string;
  signCount: number;
  userPresent: boolean;
  userVerified: boolean;
  reason?: string;
}

/**
 * Derive deterministic WebAuthn base64url challenge bound to a Settler manifest root
 */
export function deriveManifestWebAuthnChallenge(targetManifestRoot: string): string {
  return crypto
    .createHash("sha256")
    .update(`settler:webauthn:v1:${targetManifestRoot}`, "utf8")
    .digest("base64url");
}

/**
 * Verify a FIDO2/WebAuthn hardware assertion bound to a manifest root
 */
export function verifyWebAuthnQuorumAssertion(
  assertion: WebAuthnAssertionInput,
  options: WebAuthnVerifyOptions
): WebAuthnVerificationOutcome {
  const baseFail = (reason: string, signCount = 0, up = false, uv = false) => ({
    valid: false,
    credentialId: assertion.credentialId,
    role: assertion.role,
    identity: assertion.identity,
    signCount,
    userPresent: up,
    userVerified: uv,
    reason,
  });

  try {
    const authData = Buffer.from(assertion.authenticatorDataB64Url, "base64url");
    if (authData.length < 37) {
      return baseFail("authenticatorData shorter than 37-byte FIDO2 minimum");
    }

    // 1. Verify RP ID hash (bytes 0..32)
    const expectedRpHash = crypto
      .createHash("sha256")
      .update(options.expectedRpId, "utf8")
      .digest();
    const actualRpHash = authData.subarray(0, 32);
    if (!crypto.timingSafeEqual(expectedRpHash, actualRpHash)) {
      return baseFail("WebAuthn RP ID hash mismatch");
    }

    // 2. Verify flags (byte 32): UP = 0x01, UV = 0x04
    const flags = authData[32] ?? 0;
    const userPresent = (flags & 0x01) !== 0;
    const userVerified = (flags & 0x04) !== 0;
    const signCount = authData.readUInt32BE(33);

    if (!userPresent) {
      return baseFail(
        "WebAuthn User Presence (UP) flag not set",
        signCount,
        userPresent,
        userVerified
      );
    }
    if ((options.requireUserVerification ?? true) && !userVerified) {
      return baseFail(
        "WebAuthn User Verification (UV) flag required for financial quorum",
        signCount,
        userPresent,
        userVerified
      );
    }

    // 3. Monotonic signCount clone detection (when authenticator uses non-zero counters)
    if (
      options.previousSignCount !== undefined &&
      (signCount > 0 || options.previousSignCount > 0) &&
      signCount <= options.previousSignCount
    ) {
      return baseFail(
        `Possible cloned authenticator: signCount ${signCount} <= previous ${options.previousSignCount}`,
        signCount,
        userPresent,
        userVerified
      );
    }

    // 4. Verify clientDataJSON type, origin, and challenge bound to targetManifestRoot
    const clientDataBuf = Buffer.from(assertion.clientDataJsonB64Url, "base64url");
    const clientData = JSON.parse(clientDataBuf.toString("utf8")) as {
      type?: string;
      challenge?: string;
      origin?: string;
    };

    if (clientData.type !== "webauthn.get") {
      return baseFail(
        `Unexpected WebAuthn type: ${String(clientData.type)}`,
        signCount,
        userPresent,
        userVerified
      );
    }
    if (clientData.origin !== options.expectedOrigin) {
      return baseFail(
        `WebAuthn origin mismatch: expected '${options.expectedOrigin}', got '${String(clientData.origin)}'`,
        signCount,
        userPresent,
        userVerified
      );
    }
    const expectedChallenge = deriveManifestWebAuthnChallenge(options.targetManifestRoot);
    if (clientData.challenge !== expectedChallenge) {
      return baseFail(
        "WebAuthn challenge does not match manifest root",
        signCount,
        userPresent,
        userVerified
      );
    }

    // 5. Verify cryptographic signature over authenticatorData || SHA-256(clientDataJSON)
    const clientDataHash = crypto.createHash("sha256").update(clientDataBuf).digest();
    const signedData = Buffer.concat([authData, clientDataHash]);
    const signature = Buffer.from(assertion.signatureB64Url, "base64url");
    const keyObject = crypto.createPublicKey(assertion.publicKeyPem);
    const keyType = keyObject.asymmetricKeyType as string | undefined;

    const hashAlg =
      keyType === "ed25519" ||
      keyType === "ml-dsa-65" ||
      keyType === "ml-dsa-87" ||
      keyType === "slh-dsa-sha2-128s"
        ? null
        : "sha256";

    const verified = crypto.verify(hashAlg, signedData, keyObject, signature);
    if (!verified) {
      return baseFail(
        "WebAuthn hardware assertion signature failed verification",
        signCount,
        userPresent,
        userVerified
      );
    }

    return {
      valid: true,
      credentialId: assertion.credentialId,
      role: assertion.role,
      identity: assertion.identity,
      signCount,
      userPresent,
      userVerified,
    };
  } catch (err) {
    return baseFail(err instanceof Error ? err.message : "Invalid WebAuthn assertion");
  }
}
