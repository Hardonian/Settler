import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { safeJsonParse } from "@/lib/utils/safe-parse";
import type {
  EvidenceManifest,
  ManifestHashAlgorithm,
  NamedFile,
  PqcSignatureAlgorithm,
  PqcVerificationRequest,
  PqcVerificationResult,
  SmtProof,
  SmtVerificationResult,
  VerificationResult,
} from "@/types/verification";
import {
  verifyManifestWithHasher,
  type WasmVerificationResponse,
  type WasmVerifier,
} from "./verify.shared";

let wasmModule: WasmVerifier | null = null;

export async function hashHex(
  bytes: Uint8Array | number[],
  algorithm: ManifestHashAlgorithm = "sha256"
): Promise<string> {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return createHash(algorithm).update(data).digest("hex");
}

export async function sha256Hex(bytes: Uint8Array | number[]): Promise<string> {
  return hashHex(bytes, "sha256");
}

export async function verifyManifestNative(
  manifest: EvidenceManifest,
  files: NamedFile[]
): Promise<VerificationResult> {
  return verifyManifestWithHasher(manifest, files, sha256Hex, hashHex);
}

export async function loadVerifier(): Promise<WasmVerifier | null> {
  if (wasmModule) return wasmModule;

  const candidates = [
    path.resolve(process.cwd(), "public/wasm"),
    path.resolve(process.cwd(), "packages/web/public/wasm"),
    path.resolve(__dirname, "../../../public/wasm"),
    path.resolve(__dirname, "../../public/wasm"),
  ];
  const foundDir = candidates.find((directory) =>
    existsSync(path.join(directory, "settler_verify_wasm.js"))
  );
  if (!foundDir) return null;

  try {
    const moduleUrl = pathToFileURL(path.join(foundDir, "settler_verify_wasm.js")).href;
    const importedModule = await import(moduleUrl);
    if (typeof importedModule.initSync === "function") {
      const wasmPath = path.join(foundDir, "settler_verify_wasm_bg.wasm");
      if (existsSync(wasmPath)) {
        importedModule.initSync({ module: readFileSync(wasmPath) });
      }
    }
    if (typeof importedModule.verify_manifest === "function") {
      wasmModule = importedModule as WasmVerifier;
    }
  } catch (error) {
    console.warn("[verify] Node WASM verifier unavailable", error);
  }

  return wasmModule;
}

export async function verifyBundle(
  manifest: EvidenceManifest,
  files: NamedFile[]
): Promise<VerificationResult> {
  try {
    const verifier = await loadVerifier();
    if (verifier) {
      const response = safeJsonParse<WasmVerificationResponse>(
        verifier.verify_manifest(JSON.stringify(manifest), JSON.stringify(files)),
        "WASM verification response"
      );
      if (response && !response.error) {
        return { success: response.success, mismatches: response.mismatches };
      }
    }
  } catch (error) {
    console.warn("[verify] Node WASM execution failed; using Web Crypto fallback", error);
  }

  return verifyManifestNative(manifest, files);
}

export async function verifySmt(proof: SmtProof): Promise<SmtVerificationResult> {
  try {
    const verifier = await loadVerifier();
    if (verifier?.verify_smt) {
      const response = safeJsonParse<SmtVerificationResult>(
        verifier.verify_smt(JSON.stringify(proof)),
        "WASM SMT verification response"
      );
      if (response) return response;
    }
  } catch (error) {
    console.warn("[verify] Node WASM SMT verification failed", error);
  }

  return {
    valid: false,
    computed_root: "",
    expected_root: proof.root_hex,
    is_non_inclusion: !proof.value_hex,
    error: "Node WASM SMT verifier unavailable or execution failed",
  };
}

const SPKI_HEADERS: Record<PqcSignatureAlgorithm, Buffer> = {
  "ml-dsa-65": Buffer.from("308207b2300b0609608648016503040312038207a100", "hex"),
  "slh-dsa-sha2-128s": Buffer.from("3030300b0609608648016503040314032100", "hex"),
  "slh-dsa-sha2-128f": Buffer.from("3030300b0609608648016503040315032100", "hex"),
};

/**
 * Verifies a NIST FIPS 204/205 PQC signature via the Rust WASM verifier when available,
 * falling back to native Node.js 24+ / OpenSSL 3.5+ verification.
 */
export async function verifyPqcSignature(
  request: PqcVerificationRequest
): Promise<PqcVerificationResult> {
  try {
    const verifier = await loadVerifier();
    if (verifier?.verify_pqc_signature) {
      const response = safeJsonParse<PqcVerificationResult>(
        verifier.verify_pqc_signature(JSON.stringify(request)),
        "WASM PQC verification response"
      );
      if (response) return response;
    }
  } catch (error) {
    console.warn(
      "[verify] Node WASM PQC verification failed; falling back to native crypto",
      error
    );
  }

  try {
    const rawOrSpki = Buffer.from(request.public_key_hex, "hex");
    const prefix = SPKI_HEADERS[request.algorithm];
    const spkiDer =
      rawOrSpki.length > prefix.length && rawOrSpki.subarray(0, prefix.length).equals(prefix)
        ? rawOrSpki
        : Buffer.concat([prefix, rawOrSpki]);

    const keyObject = createPublicKey({ key: spkiDer, format: "der", type: "spki" });
    const message = request.message_hex
      ? Buffer.from(request.message_hex, "hex")
      : Buffer.from(request.message ?? "", "utf8");
    const sig = Buffer.from(request.signature_hex, "hex");

    const valid = cryptoVerify(null, message, keyObject, sig);
    return {
      valid,
      algorithm: request.algorithm,
      quantum_safe: true,
      error: valid ? null : "Post-quantum signature verification failed",
    };
  } catch (error) {
    return {
      valid: false,
      algorithm: request.algorithm,
      quantum_safe: true,
      error: error instanceof Error ? error.message : "PQC verification failed",
    };
  }
}
