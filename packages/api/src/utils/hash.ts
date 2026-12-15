import crypto from "crypto";
import bcrypt from "bcrypt";

const SALT_ROUNDS = 12;
const HMAC_PREFIX = "hmac-sha384:";

function resolveApiKeyPepper(): string {
  const pepper = process.env.API_KEY_HASH_PEPPER || process.env.JWT_SECRET;
  if (pepper && pepper.length >= 16) {
    return pepper;
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "API_KEY_HASH_PEPPER or JWT_SECRET must be configured in production for API key hashing"
    );
  }
  return "settler-dev-api-key-pepper-256bit";
}

function computeApiKeyHmac(apiKey: string): string {
  return `${HMAC_PREFIX}${crypto
    .createHmac("sha384", resolveApiKeyPepper())
    .update(apiKey, "utf8")
    .digest("hex")}`;
}

/**
 * Hash a high-entropy 256-bit API key using keyed HMAC-SHA384 (~1,000x faster than bcrypt,
 * eliminates API auth CPU DoS, retains 192-bit post-quantum MAC security).
 */
export async function hashApiKey(apiKey: string): Promise<string> {
  return computeApiKeyHmac(apiKey);
}

/**
 * Verify an API key against either an HMAC-SHA384 digest (constant-time)
 * or a legacy bcrypt hash (zero-downtime backward compatibility).
 */
export async function verifyApiKey(apiKey: string, hash: string): Promise<boolean> {
  if (hash.startsWith(HMAC_PREFIX)) {
    const expected = Buffer.from(computeApiKeyHmac(apiKey), "utf8");
    const actual = Buffer.from(hash, "utf8");
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  }
  if (hash.startsWith("$2a$") || hash.startsWith("$2b$") || hash.startsWith("$2y$")) {
    return bcrypt.compare(apiKey, hash);
  }
  return false;
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function generateApiKey(): { key: string; prefix: string } {
  const randomBytes = crypto.randomBytes(32);
  const key = `rk_${randomBytes.toString("base64url")}`;
  const prefix = key.substring(0, 12); // First 12 characters for lookup
  return { key, prefix };
}
