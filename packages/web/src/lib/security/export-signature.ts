import { createHmac, sign, timingSafeEqual, verify } from "node:crypto";

export type ExportSigningAlgorithm = "hmac-sha256" | "hmac-sha384" | "ml-dsa-65";

export interface ExportSignatureResult {
  signature: string;
  keyId: string;
  algorithm: ExportSigningAlgorithm;
  quantumSafe?: boolean;
}

export interface ExportSignOptions {
  /** Override signing algorithm (auto-selects ml-dsa-65 when EXPORT_PQC_SIGNING_KEY_PEM is set) */
  algorithm?: ExportSigningAlgorithm;
}

export function signExportPayload(
  payload: string,
  options: ExportSignOptions = {}
): ExportSignatureResult {
  const keyId = process.env.EXPORT_SIGNING_KEY_ID || "default";
  const pqcPrivateKeyPem = process.env.EXPORT_PQC_SIGNING_KEY_PEM;

  if (options.algorithm === "ml-dsa-65" || (!options.algorithm && pqcPrivateKeyPem)) {
    if (!pqcPrivateKeyPem) {
      throw new Error("EXPORT_PQC_SIGNING_KEY_PEM is required for ML-DSA-65 export signing.");
    }
    const domainPayload = Buffer.from(`settler:export:v2:${payload}`, "utf8");
    const signature = sign(null, domainPayload, pqcPrivateKeyPem).toString("hex");
    return {
      signature,
      keyId,
      algorithm: "ml-dsa-65",
      quantumSafe: true,
    };
  }

  const secret = process.env.EXPORT_SIGNING_KEY;
  if (!secret) {
    throw new Error("EXPORT_SIGNING_KEY is required for export signing.");
  }

  const algorithm: "hmac-sha256" | "hmac-sha384" =
    options.algorithm === "hmac-sha384" ? "hmac-sha384" : "hmac-sha256";
  const digestAlg = algorithm === "hmac-sha384" ? "sha384" : "sha256";
  const signature = createHmac(digestAlg, secret).update(payload).digest("hex");

  return {
    signature,
    keyId,
    algorithm,
    quantumSafe: true, // Symmetric HMAC-SHA256/384 resists Shor's algorithm
  };
}

export function verifyExportPayload(
  payload: string,
  signature: string,
  algorithm: ExportSigningAlgorithm,
  options: { pqcPublicKeyPem?: string; secret?: string } = {}
): boolean {
  if (algorithm === "ml-dsa-65") {
    const publicKeyPem = options.pqcPublicKeyPem ?? process.env.EXPORT_PQC_PUBLIC_KEY_PEM;
    if (!publicKeyPem) return false;
    try {
      const domainPayload = Buffer.from(`settler:export:v2:${payload}`, "utf8");
      return verify(null, domainPayload, publicKeyPem, Buffer.from(signature, "hex"));
    } catch {
      return false;
    }
  }

  const secret = options.secret ?? process.env.EXPORT_SIGNING_KEY;
  if (!secret) return false;
  const digestAlg = algorithm === "hmac-sha384" ? "sha384" : "sha256";
  const expected = createHmac(digestAlg, secret).update(payload).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
