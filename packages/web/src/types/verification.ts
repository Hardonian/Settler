export type NamedFile = {
  path: string;
  bytes: number[];
};

export type ManifestHashAlgorithm = "sha256" | "sha384" | "sha512";

export type PqcSignatureAlgorithm = "ml-dsa-65" | "slh-dsa-sha2-128s" | "slh-dsa-sha2-128f";

export type PqcAttestation = {
  algorithm: PqcSignatureAlgorithm;
  key_id: string;
  public_key_hex: string;
  signature_hex: string;
  context?: string;
};

export type PqcVerificationRequest = {
  algorithm: PqcSignatureAlgorithm;
  public_key_hex: string;
  signature_hex: string;
  message?: string;
  message_hex?: string;
  context?: string;
};

export type PqcVerificationResult = {
  valid: boolean;
  algorithm: string;
  quantum_safe: boolean;
  error?: string | null;
};

export type EvidenceManifest = {
  input_hashes: Record<string, string>;
  ruleset_hash: string;
  output_hashes: Record<string, string>;
  files: { path: string; sha256: string; role: string; digest?: string }[];
  kernel_version: string;
  deterministic_statement: string;
  schema_version: string;
  hash_algorithm?: ManifestHashAlgorithm;
  signature_suite?: string;
  pqc_attestation?: PqcAttestation;
};

export type VerificationMismatch = {
  path: string;
  expected?: string | null;
  actual?: string | null;
  reason: string;
};

export type VerificationResult = {
  success: boolean;
  mismatches: VerificationMismatch[];
};

export type SmtProof = {
  key_hex: string;
  value_hex?: string | null;
  siblings_hex: string[];
  root_hex: string;
  is_inclusion: boolean;
};

export type SmtVerificationResult = {
  valid: boolean;
  computed_root: string;
  expected_root: string;
  is_non_inclusion: boolean;
  error?: string | null;
};
