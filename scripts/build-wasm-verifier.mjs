#!/usr/bin/env node
/**
 * Builds the `settler-verify-wasm` Rust crate into `packages/web/public/wasm/`
 * and verifies that all required cryptographic exports (`verify_manifest`,
 * `verify_smt`, `verify_compact_smt`, `verify_pqc_signature`) are present.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, "packages", "web", "public", "wasm");
const WASM_BIN = path.join(
  ROOT,
  "target",
  "wasm32-unknown-unknown",
  "release",
  "settler_verify_wasm.wasm"
);

function run(cmd, args) {
  execFileSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
}

console.log("Building settler-verify-wasm (wasm32-unknown-unknown release)...");
run("cargo", [
  "build",
  "-p",
  "settler-verify-wasm",
  "--target",
  "wasm32-unknown-unknown",
  "--release",
  "--locked",
]);

if (!fs.existsSync(WASM_BIN)) {
  console.error(`Expected WASM artifact not found: ${WASM_BIN}`);
  process.exit(1);
}

console.log(`Generating wasm-bindgen JS/TS bindings in ${OUT_DIR}...`);
fs.mkdirSync(OUT_DIR, { recursive: true });
run("wasm-bindgen", [WASM_BIN, "--out-dir", OUT_DIR, "--target", "web"]);

const dtsPath = path.join(OUT_DIR, "settler_verify_wasm.d.ts");
const dts = fs.readFileSync(dtsPath, "utf8");
for (const fnName of [
  "verify_manifest",
  "verify_smt",
  "verify_compact_smt",
  "verify_pqc_signature",
]) {
  if (!dts.includes(fnName)) {
    console.error(`Missing expected WASM export '${fnName}' in ${dtsPath}`);
    process.exit(1);
  }
}

console.log("✅ settler-verify-wasm built and PQC/SMT/manifest exports verified.");
