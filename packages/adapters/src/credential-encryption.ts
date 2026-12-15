/**
 * Credential Encryption
 *
 * Encrypts/decrypts connector credentials at rest using:
 * 1. Supabase Vault (when available)
 * 2. v2 Authenticated AES-256-GCM (12-byte nonce, HKDF-SHA384 per-record subkey,
 *    optional tenantId AAD binding, and `kid` key rotation)
 * 3. Backward-compatible decryption for legacy 16-byte IV base64 ciphertexts
 */

import { createClient } from "@supabase/supabase-js";

class CredentialEncryptionError extends Error {
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message);
    this.name = "CredentialEncryptionError";
  }
}

export interface CredentialEncryptionOptions {
  /** Binds ciphertext to a tenant via GCM AAD (prevents cross-tenant transplant) */
  tenantId?: string;
  /** Key version identifier for zero-downtime rotation */
  keyId?: string;
}

function getEncryptionKey(keyId?: string): string {
  if (keyId) {
    const versioned = process.env[`CREDENTIAL_ENCRYPTION_KEY_${keyId.toUpperCase()}`];
    if (versioned) return versioned;
    if (process.env.CREDENTIAL_ENCRYPTION_KEYS_JSON) {
      try {
        const keyring = JSON.parse(process.env.CREDENTIAL_ENCRYPTION_KEYS_JSON) as Record<
          string,
          string
        >;
        if (typeof keyring[keyId] === "string" && keyring[keyId].length > 0) {
          return keyring[keyId];
        }
      } catch {
        // Fall through to primary key
      }
    }
  }
  return process.env.CREDENTIAL_ENCRYPTION_KEY || process.env.SUPABASE_VAULT_KEY || "";
}

function decodeEncryptionKeyOrThrow(encryptionKey: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(encryptionKey)) {
    throw new CredentialEncryptionError(
      "CREDENTIAL_ENCRYPTION_KEY must be a 64-character hex string (32 bytes)",
      "INVALID_ENCRYPTION_KEY"
    );
  }

  return Buffer.from(encryptionKey, "hex");
}

function buildCredentialAad(kid: string, tenantId?: string): Buffer {
  return Buffer.from(
    JSON.stringify({ v: 2, alg: "aes-256-gcm", kid, tenantId: tenantId ?? null }),
    "utf8"
  );
}

/**
 * Encrypt credentials using Supabase Vault or v2 AES-256-GCM (12-byte nonce + HKDF-SHA384 + AAD)
 */
export async function encryptCredentials(
  credentials: Record<string, unknown>,
  supabaseUrl: string,
  supabaseServiceKey: string,
  options: CredentialEncryptionOptions = {}
): Promise<string> {
  // Option 1: Use Supabase Vault (if available)
  try {
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Store in vault and get reference
    const { data, error } = await supabase.rpc("vault_store_secret", {
      secret: JSON.stringify(credentials),
    });

    if (!error && data) {
      return data as string; // Return vault reference
    }
  } catch {
    console.warn("Supabase Vault not available, using application-level encryption");
  }

  // Option 2: Application-level v2 encryption using AES-256-GCM (12-byte IV + HKDF-SHA384 + AAD)
  const kid = options.keyId ?? process.env.CREDENTIAL_ENCRYPTION_KEY_ID ?? "v1";
  const encryptionKey = getEncryptionKey(options.keyId);
  if (!encryptionKey) {
    throw new CredentialEncryptionError(
      "Credential encryption unavailable: configure Supabase Vault or CREDENTIAL_ENCRYPTION_KEY",
      "ENCRYPTION_UNAVAILABLE"
    );
  }

  const crypto = await import("crypto");
  const masterKey = decodeEncryptionKeyOrThrow(encryptionKey);
  const salt = crypto.randomBytes(16);
  const recordKey = Buffer.from(
    crypto.hkdfSync("sha384", masterKey, salt, Buffer.from(`settler:adapter:cred:v2:${kid}`), 32)
  );
  const iv = crypto.randomBytes(12);
  const aad = buildCredentialAad(kid, options.tenantId);

  const cipher = crypto.createCipheriv("aes-256-gcm", recordKey, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(credentials), "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return JSON.stringify({
    v: 2,
    alg: "aes-256-gcm",
    kid,
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    authTag: authTag.toString("hex"),
    encrypted: encrypted.toString("hex"),
    ...(options.tenantId ? { tenantBound: true } : {}),
  });
}

/**
 * Decrypt credentials (supports Supabase Vault, v2 JSON AAD envelope, and legacy 16-byte IV base64)
 */
export async function decryptCredentials(
  encryptedCredentials: string,
  supabaseUrl: string,
  supabaseServiceKey: string,
  options: CredentialEncryptionOptions = {}
): Promise<Record<string, unknown>> {
  // Option 1: Supabase Vault
  try {
    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const { data, error } = await supabase.rpc("vault_get_secret", {
      secret_ref: encryptedCredentials,
    });

    if (!error && data) {
      return JSON.parse(data as string) as Record<string, unknown>;
    }
  } catch {
    // Not a vault reference, try application-level decryption
  }

  // Option 2: Application-level decryption
  interface CredentialEnvelopeV2 {
    v?: number;
    alg?: string;
    kid?: string;
    salt?: string;
    iv?: string;
    authTag?: string;
    encrypted?: string;
    tenantBound?: boolean;
  }
  let parsedV2: CredentialEnvelopeV2 | null = null;
  if (encryptedCredentials.trimStart().startsWith("{")) {
    try {
      const candidate = JSON.parse(encryptedCredentials) as CredentialEnvelopeV2;
      if (candidate && candidate.v === 2) {
        parsedV2 = candidate;
      }
    } catch {
      // Not valid JSON; treat as legacy base64 below
    }
  }

  const encryptionKey = getEncryptionKey(parsedV2?.kid ?? options.keyId);
  if (encryptionKey) {
    try {
      const crypto = await import("crypto");
      const masterKey = decodeEncryptionKeyOrThrow(encryptionKey);

      if (parsedV2) {
        if (
          parsedV2.alg !== "aes-256-gcm" ||
          !parsedV2.kid ||
          !parsedV2.salt ||
          !parsedV2.iv ||
          !parsedV2.authTag ||
          !parsedV2.encrypted
        ) {
          throw new Error("Invalid v2 envelope");
        }
        if (parsedV2.tenantBound && !options.tenantId) {
          throw new Error("Tenant context required");
        }
        const recordKey = Buffer.from(
          crypto.hkdfSync(
            "sha384",
            masterKey,
            Buffer.from(parsedV2.salt, "hex"),
            Buffer.from(`settler:adapter:cred:v2:${parsedV2.kid}`),
            32
          )
        );
        const decipher = crypto.createDecipheriv(
          "aes-256-gcm",
          recordKey,
          Buffer.from(parsedV2.iv, "hex")
        );
        decipher.setAAD(buildCredentialAad(parsedV2.kid, options.tenantId));
        decipher.setAuthTag(Buffer.from(parsedV2.authTag, "hex"));
        const decrypted = Buffer.concat([
          decipher.update(Buffer.from(parsedV2.encrypted, "hex")),
          decipher.final(),
        ]);
        return JSON.parse(decrypted.toString("utf8")) as Record<string, unknown>;
      }

      // Legacy base64 format: iv(16) || authTag(16) || encrypted
      const buffer = Buffer.from(encryptedCredentials, "base64");
      const iv = buffer.subarray(0, 16);
      const authTag = buffer.subarray(16, 32);
      const encrypted = buffer.subarray(32);

      const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, iv);
      decipher.setAuthTag(authTag);

      const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);

      return JSON.parse(decrypted.toString("utf8")) as Record<string, unknown>;
    } catch {
      throw new CredentialEncryptionError("Failed to decrypt credentials", "DECRYPTION_FAILED");
    }
  }

  const nodeEnv = process.env.NODE_ENV || "development";
  const insecureAllowed =
    process.env.ALLOW_INSECURE_CREDENTIAL_FALLBACK === "true" &&
    process.env.ALLOW_INSECURE_CREDENTIAL_FALLBACK_IN_DEV === "true" &&
    (nodeEnv === "development" || nodeEnv === "test");

  if (process.env.ALLOW_INSECURE_CREDENTIAL_FALLBACK === "true" && !insecureAllowed) {
    console.error(
      "[credential-encryption] ALLOW_INSECURE_CREDENTIAL_FALLBACK is set but rejected: requires NODE_ENV=development|test and ALLOW_INSECURE_CREDENTIAL_FALLBACK_IN_DEV=true (production must never use plaintext credential fallback)"
    );
  }

  if (insecureAllowed) {
    console.warn(
      "[credential-encryption] INSECURE legacy base64 credential fallback is active (dev/test only)"
    );
    try {
      return JSON.parse(Buffer.from(encryptedCredentials, "base64").toString("utf8")) as Record<
        string,
        unknown
      >;
    } catch {
      throw new CredentialEncryptionError(
        "Failed to decode credentials via insecure fallback",
        "INSECURE_FALLBACK_DECODE_FAILED"
      );
    }
  }

  throw new CredentialEncryptionError(
    "Credential decryption unavailable: configure Supabase Vault or CREDENTIAL_ENCRYPTION_KEY",
    "DECRYPTION_UNAVAILABLE"
  );
}

/**
 * Encrypt a single token/secret
 */
export async function encryptToken(
  token: string,
  supabaseUrl: string,
  supabaseServiceKey: string,
  options: CredentialEncryptionOptions = {}
): Promise<string> {
  return encryptCredentials({ token }, supabaseUrl, supabaseServiceKey, options);
}

/**
 * Decrypt a single token/secret
 */
export async function decryptToken(
  encryptedToken: string,
  supabaseUrl: string,
  supabaseServiceKey: string,
  options: CredentialEncryptionOptions = {}
): Promise<string> {
  const decrypted = await decryptCredentials(
    encryptedToken,
    supabaseUrl,
    supabaseServiceKey,
    options
  );
  return decrypted.token as string;
}
