// WASM module type declarations
declare module "/wasm/settler_verify_wasm.js" {
  export function verify_manifest(manifestJson: string, filesJson: string): string;
  export function verify_smt(proofJson: string): string;
  export function verify_compact_smt(compactProofJson: string): string;
  export function verify_pqc_signature(requestJson: string): string;
}

declare module "*?raw" {
  const content: any;
  export default content;
}
