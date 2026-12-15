/**
 * Encryption Utilities
 *
 * - v2 Standard: AES-256-GCM (12-byte nonce) + per-record HKDF-SHA384 subkey +
 *   authenticated metadata/tenant AAD binding + `kid` key rotation.
 * - v3 Post-Quantum Envelope: NIST FIPS 203 ML-KEM-768/1024 key encapsulation
 *   wrapping a per-record AES-256-GCM DEK with mandatory tenant AAD binding.
 * - Backward compatible decryption for v1 JSON (16-byte IV) and legacy base64 formats.
 */

import crypto from "crypto";
import { SecretsManager } from "./SecretsManager";
import { config } from "../../config";

const ALGORITHM = "aes-256-gcm";
const GCM_IV_LENGTH = 12;
const LEGACY_IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
const HKDF_SALT_LENGTH = 16;

export type PqcKemAlgorithm = "ml-kem-768" | "ml-kem-1024";

export interface EncryptionOptions {
  /** Binds ciphertext to a specific tenant via GCM AAD (prevents cross-tenant transplant) */
  tenantId?: string;
  /** Key version identifier for zero-downtime key rotation */
  keyId?: string;
  /** Optional domain/purpose context bound into AAD (e.g., "oauth_token", "webhook_secret") */
  context?: string;
}

export interface PqcEnvelopeOptions {
  tenantId: string;
  keyId: string;
  context?: string;
  kemAlgorithm?: PqcKemAlgorithm;
}

function deriveKeyMaterialFromSecret(key: string): Buffer {
  // Handle both hex-encoded and raw string keys
  if (/^[0-9a-fA-F]{64}$/.test(key) || /^[0-9a-fA-F]{128}$/.test(key)) {
    return Buffer.from(key, "hex").subarray(0, 32);
  }

  const keyBuffer = Buffer.from(key, "utf8");
  if (keyBuffer.length < 32) {
    // Legacy scrypt derivation for short keys (preserves compatibility with legacy fixtures)
    return crypto.scryptSync(key, "salt", 32);
  }

  return keyBuffer.subarray(0, 32);
}

function lookupKeyRingSecret(keyId: string): string | undefined {
  const perKeySecret = SecretsManager.getSecret(`ENCRYPTION_KEY_${keyId.toUpperCase()}`);
  if (perKeySecret) {
    return perKeySecret;
  }

  const rawKeyring = SecretsManager.getSecret("ENCRYPTION_KEYS_JSON");
  if (rawKeyring) {
    try {
      const keyring = JSON.parse(rawKeyring) as Record<string, string>;
      if (typeof keyring[keyId] === "string" && keyring[keyId].length > 0) {
        return keyring[keyId];
      }
    } catch {
      // Ignore malformed keyring JSON and fall through to primary key
    }
  }

  return undefined;
}

/**
 * Get master encryption key from SecretsManager, versioned keyring, or config fallback
 */
function getEncryptionKey(keyName: string = "ENCRYPTION_KEY", keyId?: string): Buffer {
  let key: string | undefined;

  if (keyId && keyName === "ENCRYPTION_KEY") {
    key = lookupKeyRingSecret(keyId);
  }

  if (!key) {
    key = SecretsManager.getSecret(keyName);
  }

  // Fallback to config for backward compatibility
  if (!key && keyName === "ENCRYPTION_KEY") {
    key = config.encryption.key;
  }

  if (!key) {
    throw new Error(`Encryption key ${keyName} not found`);
  }

  return deriveKeyMaterialFromSecret(key);
}

function buildAad(params: {
  version: number;
  alg: string;
  kid: string;
  tenantId?: string;
  context?: string;
}): Buffer {
  return Buffer.from(
    JSON.stringify({
      v: params.version,
      alg: params.alg,
      kid: params.kid,
      tenantId: params.tenantId ?? null,
      context: params.context ?? null,
    }),
    "utf8"
  );
}

function deriveRecordKey(masterKey: Buffer, salt: Buffer, kid: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync("sha384", masterKey, salt, Buffer.from(`settler:enc:v2:${kid}`, "utf8"), 32)
  );
}

/**
 * Encrypt sensitive data using v2 AES-256-GCM with 12-byte nonce, per-record HKDF-SHA384 subkey,
 * key version `kid`, and authenticated metadata + optional `tenantId` AAD binding.
 */
export function encrypt(
  data: string,
  keyName: string = "ENCRYPTION_KEY",
  options: EncryptionOptions = {}
): string {
  const kid = options.keyId ?? process.env.ENCRYPTION_KEY_ID ?? "v1";
  const masterKey = getEncryptionKey(keyName, options.keyId);
  const salt = crypto.randomBytes(HKDF_SALT_LENGTH);
  const recordKey = deriveRecordKey(masterKey, salt, kid);
  const iv = crypto.randomBytes(GCM_IV_LENGTH);

  const aad = buildAad({
    version: 2,
    alg: ALGORITHM,
    kid,
    tenantId: options.tenantId,
    context: options.context,
  });

  const cipher = crypto.createCipheriv(ALGORITHM, recordKey, iv);
  cipher.setAAD(aad);

  let encrypted = cipher.update(data, "utf8", "hex");
  encrypted += cipher.final("hex");

  const authTag = cipher.getAuthTag();

  return JSON.stringify({
    iv: iv.toString("hex"),
    encrypted,
    authTag: authTag.toString("hex"),
    version: 2,
    alg: ALGORITHM,
    kid,
    salt: salt.toString("hex"),
    ...(options.tenantId ? { tenantBound: true } : {}),
  });
}

/**
 * Decrypt sensitive data across v2 (HKDF + AAD + 12-byte IV), v1 JSON, and legacy base64 formats.
 * If the ciphertext was encrypted with `tenantId` / `context`, the identical values MUST be supplied.
 */
export function decrypt(
  encryptedData: string,
  keyName: string = "ENCRYPTION_KEY",
  options: EncryptionOptions = {}
): string {
  let parsed: {
    iv?: string;
    encrypted?: string;
    authTag?: string;
    version?: number;
    alg?: string;
    kid?: string;
    salt?: string;
    tenantBound?: boolean;
  };

  try {
    parsed = JSON.parse(encryptedData) as typeof parsed;
  } catch {
    // Fallback to legacy base64 format (backward compatibility)
    const key = getEncryptionKey(keyName);
    const data = Buffer.from(encryptedData, "base64");
    const SALT_LENGTH = 64;
    const TAG_POSITION = SALT_LENGTH + LEGACY_IV_LENGTH;
    const ENCRYPTED_POSITION = TAG_POSITION + AUTH_TAG_LENGTH;

    const salt = data.subarray(0, SALT_LENGTH);
    const iv = data.subarray(SALT_LENGTH, TAG_POSITION);
    const authTag = data.subarray(TAG_POSITION, ENCRYPTED_POSITION);
    const encryptedBuffer = data.subarray(ENCRYPTED_POSITION);

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAAD(salt);
    decipher.setAuthTag(authTag);

    return decipher.update(encryptedBuffer, undefined, "utf8") + decipher.final("utf8");
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.iv !== "string" ||
    typeof parsed.encrypted !== "string" ||
    typeof parsed.authTag !== "string"
  ) {
    throw new Error("Invalid encrypted payload structure");
  }

  const iv = Buffer.from(parsed.iv, "hex");
  const authTag = Buffer.from(parsed.authTag, "hex");

  // v2 format with HKDF-SHA384 per-record subkey + AAD binding + kid rotation
  if (parsed.version === 2) {
    if (
      parsed.alg !== ALGORITHM ||
      typeof parsed.kid !== "string" ||
      typeof parsed.salt !== "string"
    ) {
      throw new Error("Invalid v2 encrypted payload metadata");
    }
    if (parsed.tenantBound && !options.tenantId) {
      throw new Error("Tenant context is required to decrypt tenant-bound ciphertext");
    }

    const masterKey = getEncryptionKey(keyName, parsed.kid);
    const recordKey = deriveRecordKey(masterKey, Buffer.from(parsed.salt, "hex"), parsed.kid);
    const aad = buildAad({
      version: 2,
      alg: parsed.alg,
      kid: parsed.kid,
      tenantId: options.tenantId,
      context: options.context,
    });

    const decipher = crypto.createDecipheriv(ALGORITHM, recordKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(parsed.encrypted, "hex", "utf8");
    decrypted += decipher.final("utf8");
    return decrypted;
  }

  // v1 JSON format (backward compatibility)
  const key = getEncryptionKey(keyName);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(parsed.encrypted, "hex", "utf8");
  decrypted += decipher.final("utf8");

  return decrypted;
}

/**
 * Re-encrypt a ciphertext (legacy, v1, or older kid) under a new key version without exposing plaintext externally.
 */
export function rotateEncryptedRecord(
  encryptedData: string,
  params: {
    tenantId?: string;
    context?: string;
    fromKeyName?: string;
    toKeyName?: string;
    toKeyId: string;
  }
): string {
  const plaintext = decrypt(encryptedData, params.fromKeyName ?? "ENCRYPTION_KEY", {
    tenantId: params.tenantId,
    context: params.context,
  });
  return encrypt(plaintext, params.toKeyName ?? "ENCRYPTION_KEY", {
    tenantId: params.tenantId,
    context: params.context,
    keyId: params.toKeyId,
  });
}

/**
 * Post-Quantum Envelope Encryption (v3):
 * Generates a fresh 256-bit DEK, encrypts plaintext via AES-256-GCM with mandatory tenant AAD,
 * and wraps the DEK using NIST FIPS 203 ML-KEM-768/1024 + HKDF-SHA384.
 */
export function encryptEnvelopePqc(
  plaintext: string,
  recipientMlKemPublicKeyPem: string,
  options: PqcEnvelopeOptions
): string {
  if (!options.tenantId) {
    throw new Error("tenantId is required for post-quantum envelope encryption");
  }

  const kemAlgorithm: PqcKemAlgorithm = options.kemAlgorithm ?? "ml-kem-768";
  const publicKey = crypto.createPublicKey(recipientMlKemPublicKeyPem);
  const actualKeyType = publicKey.asymmetricKeyType as string | undefined;
  if (actualKeyType !== kemAlgorithm) {
    throw new Error(
      `ML-KEM public key mismatch: expected '${kemAlgorithm}', got '${actualKeyType ?? "unknown"}'`
    );
  }

  const dek = crypto.randomBytes(32);
  const aad = buildAad({
    version: 3,
    alg: `${kemAlgorithm}+${ALGORITHM}`,
    kid: options.keyId,
    tenantId: options.tenantId,
    context: options.context,
  });

  // 1. Encrypt payload with per-record DEK
  const dataIv = crypto.randomBytes(GCM_IV_LENGTH);
  const dataCipher = crypto.createCipheriv(ALGORITHM, dek, dataIv);
  dataCipher.setAAD(aad);
  const encrypted = Buffer.concat([dataCipher.update(plaintext, "utf8"), dataCipher.final()]);
  const dataAuthTag = dataCipher.getAuthTag();

  // 2. Encapsulate shared secret via native OpenSSL 3.5+ ML-KEM
  const encapsulateFn = (
    crypto as unknown as {
      encapsulate: (key: crypto.KeyObject) => { ciphertext: Buffer; sharedKey: Buffer };
    }
  ).encapsulate;
  const { ciphertext: kemCiphertext, sharedKey } = encapsulateFn(publicKey);

  // 3. Derive KEK via HKDF-SHA384 and wrap DEK with the same tenant AAD
  const kdfSalt = crypto.randomBytes(32);
  const kek = Buffer.from(
    crypto.hkdfSync(
      "sha384",
      sharedKey,
      kdfSalt,
      Buffer.from(`settler:pqc-envelope:v3:${kemAlgorithm}:${options.keyId}`, "utf8"),
      32
    )
  );
  const wrapIv = crypto.randomBytes(GCM_IV_LENGTH);
  const wrapCipher = crypto.createCipheriv(ALGORITHM, kek, wrapIv);
  wrapCipher.setAAD(aad);
  const wrappedDek = Buffer.concat([wrapCipher.update(dek), wrapCipher.final()]);
  const wrapAuthTag = wrapCipher.getAuthTag();

  return JSON.stringify({
    version: 3,
    alg: `${kemAlgorithm}+${ALGORITHM}`,
    kemAlgorithm,
    kid: options.keyId,
    tenantBound: true,
    kemCiphertext: kemCiphertext.toString("hex"),
    kdfSalt: kdfSalt.toString("hex"),
    wrapIv: wrapIv.toString("hex"),
    wrappedDek: wrappedDek.toString("hex"),
    wrapAuthTag: wrapAuthTag.toString("hex"),
    iv: dataIv.toString("hex"),
    encrypted: encrypted.toString("hex"),
    authTag: dataAuthTag.toString("hex"),
  });
}

/**
 * Decrypt a v3 Post-Quantum ML-KEM envelope. Enforces strict tenantId + context AAD binding.
 */
export function decryptEnvelopePqc(
  envelopeJson: string,
  recipientMlKemPrivateKeyPem: string,
  options: { tenantId: string; context?: string }
): string {
  if (!options.tenantId) {
    throw new Error("tenantId is required for post-quantum envelope decryption");
  }

  const parsed = JSON.parse(envelopeJson) as {
    version: number;
    alg: string;
    kemAlgorithm: PqcKemAlgorithm;
    kid: string;
    kemCiphertext: string;
    kdfSalt: string;
    wrapIv: string;
    wrappedDek: string;
    wrapAuthTag: string;
    iv: string;
    encrypted: string;
    authTag: string;
  };

  if (
    parsed.version !== 3 ||
    (parsed.kemAlgorithm !== "ml-kem-768" && parsed.kemAlgorithm !== "ml-kem-1024")
  ) {
    throw new Error("Invalid post-quantum envelope format");
  }

  const privateKey = crypto.createPrivateKey(recipientMlKemPrivateKeyPem);
  const actualKeyType = privateKey.asymmetricKeyType as string | undefined;
  if (actualKeyType !== parsed.kemAlgorithm) {
    throw new Error(
      `ML-KEM private key mismatch: expected '${parsed.kemAlgorithm}', got '${actualKeyType ?? "unknown"}'`
    );
  }

  const aad = buildAad({
    version: 3,
    alg: parsed.alg,
    kid: parsed.kid,
    tenantId: options.tenantId,
    context: options.context,
  });

  // 1. Decapsulate shared secret
  const decapsulateFn = (
    crypto as unknown as {
      decapsulate: (key: crypto.KeyObject, ciphertext: Buffer) => Buffer;
    }
  ).decapsulate;
  const sharedKey = decapsulateFn(privateKey, Buffer.from(parsed.kemCiphertext, "hex"));

  // 2. Derive KEK and unwrap DEK (verifying tenant AAD)
  const kek = Buffer.from(
    crypto.hkdfSync(
      "sha384",
      sharedKey,
      Buffer.from(parsed.kdfSalt, "hex"),
      Buffer.from(`settler:pqc-envelope:v3:${parsed.kemAlgorithm}:${parsed.kid}`, "utf8"),
      32
    )
  );
  const wrapDecipher = crypto.createDecipheriv(ALGORITHM, kek, Buffer.from(parsed.wrapIv, "hex"));
  wrapDecipher.setAAD(aad);
  wrapDecipher.setAuthTag(Buffer.from(parsed.wrapAuthTag, "hex"));
  const dek = Buffer.concat([
    wrapDecipher.update(Buffer.from(parsed.wrappedDek, "hex")),
    wrapDecipher.final(),
  ]);

  // 3. Decrypt payload with unwrapped DEK (verifying tenant AAD)
  const dataDecipher = crypto.createDecipheriv(ALGORITHM, dek, Buffer.from(parsed.iv, "hex"));
  dataDecipher.setAAD(aad);
  dataDecipher.setAuthTag(Buffer.from(parsed.authTag, "hex"));

  return (
    dataDecipher.update(Buffer.from(parsed.encrypted, "hex"), undefined, "utf8") +
    dataDecipher.final("utf8")
  );
}
