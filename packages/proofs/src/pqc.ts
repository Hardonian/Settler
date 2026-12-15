/**
 * Post-Quantum Cryptography (PQC) Primitives for Settler ProofPacks
 *
 * Uses native Node.js 24+ / OpenSSL 3.5+ NIST FIPS 203 / 204 / 205 algorithms
 * with zero external dependencies:
 *   - ML-KEM-768 / ML-KEM-1024 (FIPS 203) — quantum-resistant key encapsulation
 *   - ML-DSA-65 / ML-DSA-87 (FIPS 204)    — fast module-lattice digital signatures
 *   - SLH-DSA-SHA2-128s / 128f (FIPS 205) — stateless hash-based archive seals
 *   - Hybrid Ed25519 + ML-DSA-65          — AND-composed classical + PQC attestation
 */

import crypto from "node:crypto";

export type SinglePqcSignatureAlgorithm =
  "ed25519" | "ml-dsa-65" | "ml-dsa-87" | "slh-dsa-sha2-128s" | "slh-dsa-sha2-128f";

export type PqcSignatureAlgorithm = SinglePqcSignatureAlgorithm | "hybrid-ed25519-ml-dsa-65";

export type PqcArchiveSealAlgorithm = "slh-dsa-sha2-128s" | "slh-dsa-sha2-128f";

export type PqcKemAlgorithm = "ml-kem-768" | "ml-kem-1024";

export interface PqcKeyPair {
  algorithm: SinglePqcSignatureAlgorithm;
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface HybridKeyPair {
  algorithm: "hybrid-ed25519-ml-dsa-65";
  classical: PqcKeyPair;
  postQuantum: PqcKeyPair;
}

export interface KemKeyPair {
  algorithm: PqcKemAlgorithm;
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface HybridPublicKeyBundle {
  algorithm: "hybrid-ed25519-ml-dsa-65";
  classicalPublicKeyPem: string;
  postQuantumPublicKeyPem: string;
}

export interface DetachedSignatureEnvelope {
  version: "pqc-sig/v1";
  algorithm: PqcSignatureAlgorithm;
  keyId: string;
  domain: string;
  signedAtIso: string;
  /** Hex-encoded signature for single-algorithm signatures */
  signatureHex?: string;
  /** Classical Ed25519 signature hex (hybrid mode) */
  classicalSignatureHex?: string;
  /** Post-quantum ML-DSA-65 signature hex (hybrid mode) */
  postQuantumSignatureHex?: string;
}

export interface HybridVerificationResult {
  valid: boolean;
  classicalValid: boolean;
  postQuantumValid: boolean;
  reason?: string;
}

export interface EnvelopeVerificationResult {
  valid: boolean;
  algorithm: PqcSignatureAlgorithm;
  quantumSafe: boolean;
  classicalValid?: boolean;
  postQuantumValid?: boolean;
  reason?: string;
}

export interface KemWrappedDek {
  version: "pqc-kem-wrap/v1";
  kemAlgorithm: PqcKemAlgorithm;
  aeadAlgorithm: "aes-256-gcm";
  kdf: "hkdf-sha384";
  kemCiphertextHex: string;
  kdfSaltHex: string;
  ivHex: string;
  wrappedDekHex: string;
  authTagHex: string;
}

const POST_QUANTUM_SIGNATURE_ALGORITHMS = new Set<PqcSignatureAlgorithm>([
  "ml-dsa-65",
  "ml-dsa-87",
  "slh-dsa-sha2-128s",
  "slh-dsa-sha2-128f",
  "hybrid-ed25519-ml-dsa-65",
]);

/** Known ASN.1 DER SubjectPublicKeyInfo prefixes for raw key extraction */
const SPKI_PREFIX_BYTES: Record<string, number> = {
  ed25519: 12,
  "ml-dsa-65": 22,
  "ml-dsa-87": 22,
  "slh-dsa-sha2-128s": 18,
  "slh-dsa-sha2-128f": 18,
};

export function isQuantumSafeSignatureAlgorithm(algorithm: PqcSignatureAlgorithm): boolean {
  return POST_QUANTUM_SIGNATURE_ALGORITHMS.has(algorithm);
}

export function buildDomainSeparatedPayload(domain: string, message: string | Buffer): Buffer {
  const prefix = Buffer.from(`settler:sig:v1:${domain}\0`, "utf8");
  const body = Buffer.isBuffer(message) ? message : Buffer.from(message, "utf8");
  return Buffer.concat([prefix, body]);
}

/**
 * Runtime capability check for native OpenSSL 3.5+ PQC algorithms
 */
export function isPqcAlgorithmSupported(
  algorithm: SinglePqcSignatureAlgorithm | PqcKemAlgorithm
): boolean {
  try {
    (crypto.generateKeyPairSync as (type: string) => unknown)(algorithm);
    return true;
  } catch {
    return false;
  }
}

/**
 * Generate a PEM-encoded keypair for Ed25519, ML-DSA-65/87, or SLH-DSA-SHA2-128s/128f
 */
export function generatePqcKeyPair(algorithm: SinglePqcSignatureAlgorithm): PqcKeyPair {
  const { publicKey, privateKey } = (
    crypto.generateKeyPairSync as (
      type: string,
      options: {
        publicKeyEncoding: { type: "spki"; format: "pem" };
        privateKeyEncoding: { type: "pkcs8"; format: "pem" };
      }
    ) => { publicKey: string; privateKey: string }
  )(algorithm, {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  return {
    algorithm,
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
  };
}

/**
 * Generate a composite hybrid Ed25519 + ML-DSA-65 keypair
 */
export function generateHybridKeyPair(): HybridKeyPair {
  return {
    algorithm: "hybrid-ed25519-ml-dsa-65",
    classical: generatePqcKeyPair("ed25519"),
    postQuantum: generatePqcKeyPair("ml-dsa-65"),
  };
}

/**
 * Generate a NIST FIPS 203 ML-KEM keypair for quantum-resistant envelope wrapping
 */
export function generateKemKeyPair(algorithm: PqcKemAlgorithm = "ml-kem-768"): KemKeyPair {
  const { publicKey, privateKey } = (
    crypto.generateKeyPairSync as (
      type: string,
      options: {
        publicKeyEncoding: { type: "spki"; format: "pem" };
        privateKeyEncoding: { type: "pkcs8"; format: "pem" };
      }
    ) => { publicKey: string; privateKey: string }
  )(algorithm, {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  return {
    algorithm,
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
  };
}

function assertKeyAlgorithmMatches(
  keyObject: crypto.KeyObject,
  expectedAlgorithm: SinglePqcSignatureAlgorithm
): void {
  const actual = keyObject.asymmetricKeyType as string | undefined;
  if (actual !== expectedAlgorithm) {
    throw new Error(
      `Key algorithm mismatch: expected '${expectedAlgorithm}', got '${actual ?? "unknown"}'`
    );
  }
}

/**
 * Sign a domain-separated message using a single classical or post-quantum key
 */
export function signDomainMessage(
  domain: string,
  message: string | Buffer,
  privateKeyPem: string,
  algorithm: SinglePqcSignatureAlgorithm
): string {
  const keyObject = crypto.createPrivateKey(privateKeyPem);
  assertKeyAlgorithmMatches(keyObject, algorithm);
  const payload = buildDomainSeparatedPayload(domain, message);
  const signature = crypto.sign(null, payload, keyObject);
  return signature.toString("hex");
}

/**
 * Verify a domain-separated single-algorithm signature
 */
export function verifyDomainMessage(
  domain: string,
  message: string | Buffer,
  publicKeyPem: string,
  signatureHex: string,
  algorithm: SinglePqcSignatureAlgorithm
): boolean {
  if (!signatureHex || !/^[0-9a-fA-F]+$/.test(signatureHex) || signatureHex.length % 2 !== 0) {
    return false;
  }

  try {
    const keyObject = crypto.createPublicKey(publicKeyPem);
    assertKeyAlgorithmMatches(keyObject, algorithm);
    const payload = buildDomainSeparatedPayload(domain, message);
    return crypto.verify(null, payload, keyObject, Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}

/**
 * Sign a message with a single algorithm and wrap in a DetachedSignatureEnvelope
 */
export function signDetachedEnvelope(
  domain: string,
  message: string | Buffer,
  privateKeyPem: string,
  keyId: string,
  algorithm: SinglePqcSignatureAlgorithm,
  signedAtIso?: string
): DetachedSignatureEnvelope {
  const timestamp = signedAtIso ?? new Date().toISOString();
  const payload = Buffer.concat([
    Buffer.isBuffer(message) ? message : Buffer.from(message, "utf8"),
    Buffer.from(`:${timestamp}`, "utf8"),
  ]);
  const signatureHex = signDomainMessage(domain, payload, privateKeyPem, algorithm);

  return {
    version: "pqc-sig/v1",
    algorithm,
    keyId,
    domain,
    signedAtIso: timestamp,
    signatureHex,
  };
}

/**
 * Sign a message with hybrid Ed25519 + ML-DSA-65 (AND-composed)
 */
export function signHybrid(
  domain: string,
  message: string | Buffer,
  keys: { classicalPrivateKeyPem: string; postQuantumPrivateKeyPem: string },
  keyId: string,
  signedAtIso?: string
): DetachedSignatureEnvelope {
  const timestamp = signedAtIso ?? new Date().toISOString();
  const payload = Buffer.concat([
    Buffer.isBuffer(message) ? message : Buffer.from(message, "utf8"),
    Buffer.from(`:${timestamp}`, "utf8"),
  ]);

  const classicalSignatureHex = signDomainMessage(
    `${domain}:classical`,
    payload,
    keys.classicalPrivateKeyPem,
    "ed25519"
  );
  const postQuantumSignatureHex = signDomainMessage(
    `${domain}:pqc`,
    payload,
    keys.postQuantumPrivateKeyPem,
    "ml-dsa-65"
  );

  return {
    version: "pqc-sig/v1",
    algorithm: "hybrid-ed25519-ml-dsa-65",
    keyId,
    domain,
    signedAtIso: timestamp,
    classicalSignatureHex,
    postQuantumSignatureHex,
  };
}

/**
 * Verify a hybrid Ed25519 + ML-DSA-65 signature (BOTH signatures MUST pass)
 */
export function verifyHybrid(
  domain: string,
  message: string | Buffer,
  keys: { classicalPublicKeyPem: string; postQuantumPublicKeyPem: string },
  envelope: DetachedSignatureEnvelope
): HybridVerificationResult {
  if (envelope.version !== "pqc-sig/v1") {
    return {
      valid: false,
      classicalValid: false,
      postQuantumValid: false,
      reason: `Unsupported signature envelope version: ${String(envelope.version)}`,
    };
  }
  if (envelope.algorithm !== "hybrid-ed25519-ml-dsa-65") {
    return {
      valid: false,
      classicalValid: false,
      postQuantumValid: false,
      reason: `Expected hybrid-ed25519-ml-dsa-65, got ${envelope.algorithm}`,
    };
  }
  if (envelope.domain !== domain) {
    return {
      valid: false,
      classicalValid: false,
      postQuantumValid: false,
      reason: `Signature domain mismatch: expected '${domain}', got '${envelope.domain}'`,
    };
  }
  if (!envelope.classicalSignatureHex || !envelope.postQuantumSignatureHex) {
    return {
      valid: false,
      classicalValid: false,
      postQuantumValid: false,
      reason: "Hybrid envelope missing classical or post-quantum signature component",
    };
  }

  const payload = Buffer.concat([
    Buffer.isBuffer(message) ? message : Buffer.from(message, "utf8"),
    Buffer.from(`:${envelope.signedAtIso}`, "utf8"),
  ]);

  const classicalValid = verifyDomainMessage(
    `${domain}:classical`,
    payload,
    keys.classicalPublicKeyPem,
    envelope.classicalSignatureHex,
    "ed25519"
  );
  const postQuantumValid = verifyDomainMessage(
    `${domain}:pqc`,
    payload,
    keys.postQuantumPublicKeyPem,
    envelope.postQuantumSignatureHex,
    "ml-dsa-65"
  );

  const valid = classicalValid && postQuantumValid;
  return {
    valid,
    classicalValid,
    postQuantumValid,
    reason: valid
      ? undefined
      : !classicalValid && !postQuantumValid
        ? "Both classical Ed25519 and post-quantum ML-DSA-65 signatures failed verification"
        : !classicalValid
          ? "Classical Ed25519 signature failed verification"
          : "Post-quantum ML-DSA-65 signature failed verification",
  };
}

/**
 * Create a stateless hash-based SLH-DSA archive seal (NIST FIPS 205)
 * Relies solely on hash-function security for 20+ year audit retention.
 */
export function signArchiveSeal(
  message: string | Buffer,
  slhDsaPrivateKeyPem: string,
  keyId: string,
  algorithm: PqcArchiveSealAlgorithm = "slh-dsa-sha2-128s",
  signedAtIso?: string
): DetachedSignatureEnvelope {
  return signDetachedEnvelope(
    "archive-seal",
    message,
    slhDsaPrivateKeyPem,
    keyId,
    algorithm,
    signedAtIso
  );
}

/**
 * Verify a stateless hash-based SLH-DSA archive seal
 */
export function verifyArchiveSeal(
  message: string | Buffer,
  slhDsaPublicKeyPem: string,
  envelope: DetachedSignatureEnvelope
): boolean {
  if (
    envelope.version !== "pqc-sig/v1" ||
    envelope.domain !== "archive-seal" ||
    (envelope.algorithm !== "slh-dsa-sha2-128s" && envelope.algorithm !== "slh-dsa-sha2-128f") ||
    !envelope.signatureHex
  ) {
    return false;
  }

  const payload = Buffer.concat([
    Buffer.isBuffer(message) ? message : Buffer.from(message, "utf8"),
    Buffer.from(`:${envelope.signedAtIso}`, "utf8"),
  ]);

  return verifyDomainMessage(
    "archive-seal",
    payload,
    slhDsaPublicKeyPem,
    envelope.signatureHex,
    envelope.algorithm
  );
}

/**
 * Verify any DetachedSignatureEnvelope against a single PEM key or HybridPublicKeyBundle
 */
export function verifyDetachedSignatureEnvelope(
  domain: string,
  message: string | Buffer,
  envelope: DetachedSignatureEnvelope,
  verifierKey: string | HybridPublicKeyBundle
): EnvelopeVerificationResult {
  const quantumSafe = isQuantumSafeSignatureAlgorithm(envelope.algorithm);

  if (envelope.algorithm === "hybrid-ed25519-ml-dsa-65") {
    if (typeof verifierKey === "string") {
      return {
        valid: false,
        algorithm: envelope.algorithm,
        quantumSafe,
        reason: "Hybrid signature requires HybridPublicKeyBundle with both classical and PQC keys",
      };
    }
    const hybrid = verifyHybrid(domain, message, verifierKey, envelope);
    return {
      valid: hybrid.valid,
      algorithm: envelope.algorithm,
      quantumSafe,
      classicalValid: hybrid.classicalValid,
      postQuantumValid: hybrid.postQuantumValid,
      reason: hybrid.reason,
    };
  }

  if (typeof verifierKey !== "string") {
    return {
      valid: false,
      algorithm: envelope.algorithm,
      quantumSafe,
      reason: `Single-algorithm signature '${envelope.algorithm}' requires a PEM public key string`,
    };
  }

  if (envelope.version !== "pqc-sig/v1" || envelope.domain !== domain || !envelope.signatureHex) {
    return {
      valid: false,
      algorithm: envelope.algorithm,
      quantumSafe,
      reason: "Invalid detached signature envelope structure or domain mismatch",
    };
  }

  const payload = Buffer.concat([
    Buffer.isBuffer(message) ? message : Buffer.from(message, "utf8"),
    Buffer.from(`:${envelope.signedAtIso}`, "utf8"),
  ]);

  const valid = verifyDomainMessage(
    domain,
    payload,
    verifierKey,
    envelope.signatureHex,
    envelope.algorithm
  );
  return {
    valid,
    algorithm: envelope.algorithm,
    quantumSafe,
    reason: valid ? undefined : `${envelope.algorithm} signature verification failed`,
  };
}

/**
 * Extract raw public key bytes (hex) from a PEM SPKI public key for Rust/WASM interop
 */
export function extractRawPublicKeyHex(publicKeyPem: string): {
  algorithm: string;
  rawPublicKeyHex: string;
} {
  const keyObject = crypto.createPublicKey(publicKeyPem);
  const algorithm = (keyObject.asymmetricKeyType as string | undefined) ?? "unknown";
  const der = keyObject.export({ type: "spki", format: "der" }) as Buffer;
  const prefixLen = SPKI_PREFIX_BYTES[algorithm];
  if (prefixLen === undefined || der.length <= prefixLen) {
    throw new Error(`Unsupported SPKI key format for raw extraction: ${algorithm}`);
  }
  return {
    algorithm,
    rawPublicKeyHex: der.subarray(prefixLen).toString("hex"),
  };
}

/**
 * Wrap a 32-byte Data Encryption Key (DEK) using NIST FIPS 203 ML-KEM + HKDF-SHA384 + AES-256-GCM
 */
export function kemWrapKey(
  dek: Buffer,
  recipientPublicKeyPem: string,
  algorithm: PqcKemAlgorithm = "ml-kem-768",
  aad?: Buffer
): KemWrappedDek {
  const publicKey = crypto.createPublicKey(recipientPublicKeyPem);
  const actualType = publicKey.asymmetricKeyType as string | undefined;
  if (actualType !== algorithm) {
    throw new Error(
      `KEM key algorithm mismatch: expected '${algorithm}', got '${actualType ?? "unknown"}'`
    );
  }

  const encapsulateFn = (
    crypto as unknown as {
      encapsulate: (key: crypto.KeyObject) => { ciphertext: Buffer; sharedKey: Buffer };
    }
  ).encapsulate;

  const { ciphertext, sharedKey } = encapsulateFn(publicKey);
  const kdfSalt = crypto.randomBytes(32);
  const kek = Buffer.from(
    crypto.hkdfSync("sha384", sharedKey, kdfSalt, Buffer.from(`settler:kem-wrap:${algorithm}`), 32)
  );
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", kek, iv);
  if (aad && aad.length > 0) {
    cipher.setAAD(aad);
  }
  const wrappedDek = Buffer.concat([cipher.update(dek), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    version: "pqc-kem-wrap/v1",
    kemAlgorithm: algorithm,
    aeadAlgorithm: "aes-256-gcm",
    kdf: "hkdf-sha384",
    kemCiphertextHex: ciphertext.toString("hex"),
    kdfSaltHex: kdfSalt.toString("hex"),
    ivHex: iv.toString("hex"),
    wrappedDekHex: wrappedDek.toString("hex"),
    authTagHex: authTag.toString("hex"),
  };
}

/**
 * Unwrap a DEK encapsulated with kemWrapKey()
 */
export function kemUnwrapKey(
  wrapped: KemWrappedDek,
  recipientPrivateKeyPem: string,
  aad?: Buffer
): Buffer {
  if (wrapped.version !== "pqc-kem-wrap/v1") {
    throw new Error(`Unsupported KEM wrap envelope version: ${String(wrapped.version)}`);
  }

  const privateKey = crypto.createPrivateKey(recipientPrivateKeyPem);
  const actualType = privateKey.asymmetricKeyType as string | undefined;
  if (actualType !== wrapped.kemAlgorithm) {
    throw new Error(
      `KEM private key algorithm mismatch: expected '${wrapped.kemAlgorithm}', got '${actualType ?? "unknown"}'`
    );
  }

  const decapsulateFn = (
    crypto as unknown as {
      decapsulate: (key: crypto.KeyObject, ciphertext: Buffer) => Buffer;
    }
  ).decapsulate;

  const sharedKey = decapsulateFn(privateKey, Buffer.from(wrapped.kemCiphertextHex, "hex"));
  const kek = Buffer.from(
    crypto.hkdfSync(
      "sha384",
      sharedKey,
      Buffer.from(wrapped.kdfSaltHex, "hex"),
      Buffer.from(`settler:kem-wrap:${wrapped.kemAlgorithm}`),
      32
    )
  );

  const decipher = crypto.createDecipheriv("aes-256-gcm", kek, Buffer.from(wrapped.ivHex, "hex"));
  if (aad && aad.length > 0) {
    decipher.setAAD(aad);
  }
  decipher.setAuthTag(Buffer.from(wrapped.authTagHex, "hex"));

  return Buffer.concat([
    decipher.update(Buffer.from(wrapped.wrappedDekHex, "hex")),
    decipher.final(),
  ]);
}
