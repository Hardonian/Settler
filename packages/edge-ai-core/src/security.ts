/**
 * Security Utilities
 * Brand-neutral security wrappers for edge AI operations.
 * Uses authenticated AES-256-GCM (12-byte nonce) and keyed HMAC-SHA384 PII tokenization.
 */

import crypto from "crypto";

const AEAD_ALGORITHM = "aes-256-gcm";
const GCM_IV_LENGTH = 12;

/**
 * Generate secure node key (256-bit CSPRNG)
 */
export function generateNodeKey(): string {
  return `sk_edge_${crypto.randomBytes(32).toString("base64url")}`;
}

/**
 * Hash node key for storage using keyed HMAC-SHA384 (192-bit post-quantum security)
 */
export function hashNodeKey(key: string, pepper?: string): string {
  const secret =
    pepper ?? process.env.EDGE_NODE_KEY_PEPPER ?? process.env.JWT_SECRET ?? "settler-edge-pepper";
  return `hmac-sha384:${crypto.createHmac("sha384", secret).update(key, "utf8").digest("hex")}`;
}

/**
 * Verify node key against stored HMAC-SHA384 or legacy SHA-256 hex digest in constant time
 */
export function verifyNodeKey(key: string, storedHash: string, pepper?: string): boolean {
  const expected = storedHash.startsWith("hmac-sha384:")
    ? hashNodeKey(key, pepper)
    : crypto.createHash("sha256").update(key, "utf8").digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(storedHash, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Generate enrollment key (256-bit CSPRNG)
 */
export function generateEnrollmentKey(): string {
  return crypto.randomBytes(32).toString("base64url");
}

function decodeHexKey(key: string): Buffer {
  const buf = Buffer.from(key, "hex");
  if (buf.length !== 32) {
    throw new Error("Encryption key must be a 64-character hex string (32 bytes)");
  }
  return buf;
}

/**
 * Encrypt sensitive data using authenticated AES-256-GCM (12-byte nonce + optional AAD)
 */
export function encrypt(data: string, key: string, aad?: string): string {
  const keyBuf = decodeHexKey(key);
  const iv = crypto.randomBytes(GCM_IV_LENGTH);
  const cipher = crypto.createCipheriv(AEAD_ALGORITHM, keyBuf, iv);
  if (aad) {
    cipher.setAAD(Buffer.from(aad, "utf8"));
  }
  let encrypted = cipher.update(data, "utf8", "hex");
  encrypted += cipher.final("hex");
  const authTag = cipher.getAuthTag();
  return `gcm2:${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted}`;
}

/**
 * Decrypt authenticated AES-256-GCM ciphertext produced by encrypt()
 */
export function decrypt(encrypted: string, key: string, aad?: string): string {
  const keyBuf = decodeHexKey(key);
  const parts = encrypted.split(":");
  if (
    parts.length !== 4 ||
    parts[0] !== "gcm2" ||
    !parts[1] ||
    !parts[2] ||
    parts[3] === undefined
  ) {
    throw new Error("Invalid authenticated ciphertext format (expected gcm2:iv:tag:ciphertext)");
  }

  const iv = Buffer.from(parts[1], "hex");
  const authTag = Buffer.from(parts[2], "hex");
  const ciphertext = parts[3];

  const decipher = crypto.createDecipheriv(AEAD_ALGORITHM, keyBuf, iv);
  if (aad) {
    decipher.setAAD(Buffer.from(aad, "utf8"));
  }
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(ciphertext, "hex", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

/**
 * Generate non-reversible keyed HMAC-SHA384 PII redaction token (resistant to dictionary reversal)
 */
export function generatePIIToken(value: string, piiType: string, hmacKey?: string): string {
  const secret =
    hmacKey ??
    process.env.SETTLER_PII_HMAC_KEY ??
    process.env.ENCRYPTION_KEY ??
    "settler-pii-redaction-dev-key";
  const hash = crypto
    .createHmac("sha384", secret)
    .update(`${piiType}:${value}`, "utf8")
    .digest("hex")
    .substring(0, 24);
  return `[REDACTED_${piiType.toUpperCase()}_${hash}]`;
}
