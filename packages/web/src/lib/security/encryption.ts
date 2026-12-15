/**
 * Encryption Utilities for Next.js Web Package
 *
 * - v2 Standard: AES-256-GCM (12-byte nonce) + per-record HKDF-SHA384 subkey +
 *   key version (`kid`) rotation + optional `tenantId` AAD binding.
 * - v3 Post-Quantum Envelope: NIST FIPS 203 ML-KEM-768/1024 DEK wrapping.
 * - Backward compatible decryption for v1 JSON ciphertexts.
 *
 * SECURITY: Only use in Node.js runtime (API routes, Server Actions, Server Components)
 * NEVER use in client components or Edge runtime
 */

import crypto from "crypto";

const ALGORITHM = "aes-256-gcm";
const GCM_IV_LENGTH = 12;
const HKDF_SALT_LENGTH = 16;

export type PqcKemAlgorithm = "ml-kem-768" | "ml-kem-1024";

export interface WebEncryptionOptions {
  tenantId?: string;
  keyId?: string;
  context?: string;
}

function deriveMasterKey(key: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(key) || /^[0-9a-fA-F]{128}$/.test(key)) {
    return Buffer.from(key, "hex").subarray(0, 32);
  }

  const keyBuffer = Buffer.from(key, "utf8");
  if (keyBuffer.length < 32) {
    return crypto.scryptSync(key, "settler-encryption-salt", 32);
  }

  return keyBuffer.subarray(0, 32);
}

/**
 * Get encryption key from environment or versioned keyring
 */
function getEncryptionKey(keyId?: string): Buffer {
  let key: string | undefined;

  if (keyId) {
    key = process.env[`ENCRYPTION_KEY_${keyId.toUpperCase()}`];
    if (!key && process.env.ENCRYPTION_KEYS_JSON) {
      try {
        const keyring = JSON.parse(process.env.ENCRYPTION_KEYS_JSON) as Record<string, string>;
        if (typeof keyring[keyId] === "string" && keyring[keyId].length > 0) {
          key = keyring[keyId];
        }
      } catch {
        // Ignore malformed keyring JSON
      }
    }
  }

  key = key || process.env.ENCRYPTION_KEY;

  if (!key) {
    throw new Error("ENCRYPTION_KEY environment variable not configured");
  }

  return deriveMasterKey(key);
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
    crypto.hkdfSync("sha384", masterKey, salt, Buffer.from(`settler:web:enc:v2:${kid}`, "utf8"), 32)
  );
}

/**
 * Encrypt sensitive data using v2 AES-256-GCM (12-byte nonce, HKDF-SHA384 subkey, AAD binding)
 */
export function encrypt(data: string, options: WebEncryptionOptions = {}): string {
  if (!data) {
    throw new Error("Cannot encrypt empty data");
  }

  const kid = options.keyId ?? process.env.ENCRYPTION_KEY_ID ?? "v1";
  const masterKey = getEncryptionKey(options.keyId);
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
 * Decrypt data encrypted with encrypt() (supports v2 and backward-compatible v1 JSON ciphertexts)
 */
export function decrypt(encryptedData: string, options: WebEncryptionOptions = {}): string {
  if (!encryptedData) {
    throw new Error("Cannot decrypt empty data");
  }

  let parsed: {
    iv: string;
    encrypted: string;
    authTag: string;
    version?: number;
    alg?: string;
    kid?: string;
    salt?: string;
    tenantBound?: boolean;
  };

  try {
    parsed = JSON.parse(encryptedData);
  } catch {
    throw new Error("Invalid encrypted data format: must be JSON");
  }

  if (!parsed.iv || !parsed.encrypted || !parsed.authTag) {
    throw new Error("Invalid encrypted data: missing required fields");
  }

  const iv = Buffer.from(parsed.iv, "hex");
  const authTag = Buffer.from(parsed.authTag, "hex");

  if (parsed.version === 2) {
    if (parsed.alg !== ALGORITHM || !parsed.kid || !parsed.salt) {
      throw new Error("Invalid v2 encrypted data metadata");
    }
    if (parsed.tenantBound && !options.tenantId) {
      throw new Error("Tenant context is required to decrypt tenant-bound ciphertext");
    }

    const masterKey = getEncryptionKey(parsed.kid);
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

  // Backward-compatible v1 decryption
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(parsed.encrypted, "hex", "utf8");
  decrypted += decipher.final("utf8");

  return decrypted;
}

/**
 * Post-Quantum Envelope Encryption (v3) via ML-KEM-768/1024 + AES-256-GCM + tenant AAD
 */
export function encryptEnvelopePqc(
  plaintext: string,
  recipientMlKemPublicKeyPem: string,
  options: { tenantId: string; keyId: string; context?: string; kemAlgorithm?: PqcKemAlgorithm }
): string {
  if (!plaintext) {
    throw new Error("Cannot encrypt empty data");
  }
  if (!options.tenantId) {
    throw new Error("tenantId is required for post-quantum envelope encryption");
  }

  const kemAlgorithm: PqcKemAlgorithm = options.kemAlgorithm ?? "ml-kem-768";
  const publicKey = crypto.createPublicKey(recipientMlKemPublicKeyPem);
  const dek = crypto.randomBytes(32);
  const aad = buildAad({
    version: 3,
    alg: `${kemAlgorithm}+${ALGORITHM}`,
    kid: options.keyId,
    tenantId: options.tenantId,
    context: options.context,
  });

  const dataIv = crypto.randomBytes(GCM_IV_LENGTH);
  const dataCipher = crypto.createCipheriv(ALGORITHM, dek, dataIv);
  dataCipher.setAAD(aad);
  const encrypted = Buffer.concat([dataCipher.update(plaintext, "utf8"), dataCipher.final()]);
  const dataAuthTag = dataCipher.getAuthTag();

  const encapsulateFn = (
    crypto as unknown as {
      encapsulate: (key: crypto.KeyObject) => { ciphertext: Buffer; sharedKey: Buffer };
    }
  ).encapsulate;
  const { ciphertext: kemCiphertext, sharedKey } = encapsulateFn(publicKey);

  const kdfSalt = crypto.randomBytes(32);
  const kek = Buffer.from(
    crypto.hkdfSync(
      "sha384",
      sharedKey,
      kdfSalt,
      Buffer.from(`settler:web:pqc-envelope:v3:${kemAlgorithm}:${options.keyId}`, "utf8"),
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
 * Decrypt a v3 Post-Quantum ML-KEM envelope with strict tenant AAD verification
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
  const aad = buildAad({
    version: 3,
    alg: parsed.alg,
    kid: parsed.kid,
    tenantId: options.tenantId,
    context: options.context,
  });

  const decapsulateFn = (
    crypto as unknown as {
      decapsulate: (key: crypto.KeyObject, ciphertext: Buffer) => Buffer;
    }
  ).decapsulate;
  const sharedKey = decapsulateFn(privateKey, Buffer.from(parsed.kemCiphertext, "hex"));

  const kek = Buffer.from(
    crypto.hkdfSync(
      "sha384",
      sharedKey,
      Buffer.from(parsed.kdfSalt, "hex"),
      Buffer.from(`settler:web:pqc-envelope:v3:${parsed.kemAlgorithm}:${parsed.kid}`, "utf8"),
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

  const dataDecipher = crypto.createDecipheriv(ALGORITHM, dek, Buffer.from(parsed.iv, "hex"));
  dataDecipher.setAAD(aad);
  dataDecipher.setAuthTag(Buffer.from(parsed.authTag, "hex"));

  return (
    dataDecipher.update(Buffer.from(parsed.encrypted, "hex"), undefined, "utf8") +
    dataDecipher.final("utf8")
  );
}

/**
 * Check if encryption key is configured
 * Useful for graceful degradation
 */
export function isEncryptionAvailable(): boolean {
  return !!process.env.ENCRYPTION_KEY;
}
