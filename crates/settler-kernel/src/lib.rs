use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};

pub mod chaos;
#[cfg(not(target_arch = "wasm32"))]
pub mod plugin_runtime;
pub mod pqc;
pub mod smt;
pub mod streaming;
pub use chaos::{run_chaos_fuzz, ChaosFuzzReport, ChaosRng};
pub use pqc::{
    hash_bytes_with_alg, verify_pqc_request, verify_pqc_signature_bytes, HashAlgorithm,
    PqcAlgorithm, PqcAttestation, PqcVerificationRequest, PqcVerificationResult,
};
pub use smt::{
    compress_smt_proof, expand_smt_proof, get_empty_hashes, hash_empty_leaf, hash_leaf, hash_nodes,
    verify_compact_smt_proof, verify_smt_proof, CompactSmtProof, SmtProof, SmtVerificationResult,
    SparseMerkleTree, SMT_DEPTH,
};

pub const SCHEMA_VERSION: &str = "v1";
pub const SCHEMA_VERSION_V2: &str = "v2";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RoundingMode {
    Exact,
    Up,
    Down,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum VarianceType {
    MissingLeft,
    MissingRight,
    AmountDelta,
    AttributeMismatch,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Info,
    Warning,
    Critical,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NormalizedRecord {
    pub record_id: String,
    pub source: String,
    pub timestamp: String,
    pub amount_minor_units: i64,
    pub currency: String,
    #[serde(default)]
    pub attributes: BTreeMap<String, String>,
    pub schema_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Ruleset {
    #[serde(default)]
    pub match_keys: Vec<String>,
    #[serde(default)]
    pub compare_keys: Vec<String>,
    pub tolerance_minor_units: i64,
    pub rounding_mode: RoundingMode,
    pub timezone: String,
    pub schema_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Variance {
    pub variance_id: String,
    pub variance_type: VarianceType,
    pub severity: Severity,
    pub left_record_id: Option<String>,
    pub right_record_id: Option<String>,
    pub amount_delta_minor_units: Option<i64>,
    pub rationale: String,
    pub schema_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VarianceReport {
    pub variances: Vec<Variance>,
    pub summary_hash: String,
    pub schema_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ManifestFile {
    pub path: String,
    pub sha256: String,
    pub role: String,
    /// Optional crypto-agile digest (SHA-384 / SHA-512) used by v2 manifests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EvidenceManifest {
    pub input_hashes: BTreeMap<String, String>,
    pub ruleset_hash: String,
    pub output_hashes: BTreeMap<String, String>,
    pub files: Vec<ManifestFile>,
    pub kernel_version: String,
    pub deterministic_statement: String,
    pub schema_version: String,
    /// Crypto-agile digest algorithm (`sha256` default for v1; `sha384`/`sha512` for v2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash_algorithm: Option<HashAlgorithm>,
    /// Optional signature suite identifier (e.g. `"ml-dsa-65"`, `"slh-dsa-sha2-128s"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature_suite: Option<String>,
    /// Optional post-quantum attestation sealing the canonical manifest body.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pqc_attestation: Option<PqcAttestation>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VerificationMismatch {
    pub path: String,
    pub expected: Option<String>,
    pub actual: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VerificationResult {
    pub success: bool,
    pub mismatches: Vec<VerificationMismatch>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NamedFile {
    pub path: String,
    #[serde(with = "serde_bytes")]
    pub bytes: Vec<u8>,
}

fn hash_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn format_ecmascript_number(value: f64) -> String {
    if value == 0.0 {
        return "0".to_string();
    }

    let mut buffer = ryu::Buffer::new();
    let rendered = buffer.format_finite(value);
    let (sign, unsigned) = rendered
        .strip_prefix('-')
        .map_or(("", rendered), |rest| ("-", rest));
    let (mantissa, explicit_exponent) = unsigned
        .split_once(['e', 'E'])
        .map_or((unsigned, 0), |(mantissa, exponent)| {
            (mantissa, exponent.parse::<i32>().unwrap_or(0))
        });
    let fractional_digits = mantissa
        .split_once('.')
        .map_or(0, |(_, fraction)| fraction.len() as i32);
    let digits = mantissa.replace('.', "");
    let decimal_position = digits.len() as i32 + explicit_exponent - fractional_digits;

    let body = if decimal_position > 0 && decimal_position <= 21 {
        let decimal_position = decimal_position as usize;
        if decimal_position >= digits.len() {
            format!("{}{}", digits, "0".repeat(decimal_position - digits.len()))
        } else {
            format!(
                "{}.{}",
                &digits[..decimal_position],
                &digits[decimal_position..]
            )
        }
    } else if decimal_position <= 0 && decimal_position > -6 {
        format!("0.{}{}", "0".repeat((-decimal_position) as usize), digits)
    } else {
        let exponent = decimal_position - 1;
        let coefficient = if digits.len() == 1 {
            digits
        } else {
            format!("{}.{}", &digits[..1], &digits[1..])
        };
        format!(
            "{}e{}{}",
            coefficient,
            if exponent >= 0 { "+" } else { "" },
            exponent
        )
    };

    format!("{sign}{body}")
}

fn write_canonical_json(
    value: &serde_json::Value,
    output: &mut String,
) -> Result<(), serde_json::Error> {
    match value {
        serde_json::Value::Null => output.push_str("null"),
        serde_json::Value::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
        serde_json::Value::Number(value) => {
            if let Some(integer) = value.as_i64() {
                output.push_str(&integer.to_string());
            } else if let Some(integer) = value.as_u64() {
                output.push_str(&integer.to_string());
            } else {
                output.push_str(&format_ecmascript_number(value.as_f64().unwrap_or(0.0)));
            }
        }
        serde_json::Value::String(value) => {
            output.push_str(&serde_json::to_string(value)?);
        }
        serde_json::Value::Array(values) => {
            output.push('[');
            for (index, value) in values.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                write_canonical_json(value, output)?;
            }
            output.push(']');
        }
        serde_json::Value::Object(values) => {
            let mut entries = values.iter().collect::<Vec<_>>();
            entries.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));

            output.push('{');
            for (index, (key, value)) in entries.into_iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                output.push_str(&serde_json::to_string(key)?);
                output.push(':');
                write_canonical_json(value, output)?;
            }
            output.push('}');
        }
    }
    Ok(())
}

/// Serializes a value using RFC 8785 property ordering and JSON string rules.
/// Settler kernel commitments use integer monetary values, avoiding cross-runtime
/// floating-point representation as a cryptographic input.
pub fn canonical_json_bytes<T: Serialize>(value: &T) -> Result<Vec<u8>, serde_json::Error> {
    let value = serde_json::to_value(value)?;
    let mut output = String::new();
    write_canonical_json(&value, &mut output)?;
    Ok(output.into_bytes())
}

fn hash_json<T: Serialize>(value: &T) -> Result<String, serde_json::Error> {
    let bytes = canonical_json_bytes(value)?;
    Ok(hash_bytes(&bytes))
}

fn cmp_records(a: &NormalizedRecord, b: &NormalizedRecord) -> std::cmp::Ordering {
    (
        a.record_id.as_str(),
        a.source.as_str(),
        a.timestamp.as_str(),
        a.amount_minor_units,
        a.currency.as_str(),
        &a.attributes,
    )
        .cmp(&(
            b.record_id.as_str(),
            b.source.as_str(),
            b.timestamp.as_str(),
            b.amount_minor_units,
            b.currency.as_str(),
            &b.attributes,
        ))
}

fn canonicalize_records(mut records: Vec<NormalizedRecord>) -> Vec<NormalizedRecord> {
    for record in &mut records {
        if record.schema_version.is_empty() {
            record.schema_version = SCHEMA_VERSION.to_string();
        }
    }
    records.sort_by(cmp_records);
    records
}

fn match_value(record: &NormalizedRecord, key: &str) -> String {
    match key {
        "record_id" => record.record_id.clone(),
        "source" => record.source.clone(),
        "timestamp" => record.timestamp.clone(),
        "currency" => record.currency.clone(),
        _ => record
            .attributes
            .get(key)
            .cloned()
            .unwrap_or_else(|| "<missing>".to_string()),
    }
}

fn make_match_key(record: &NormalizedRecord, ruleset: &Ruleset) -> String {
    if ruleset.match_keys.is_empty() {
        return record.record_id.clone();
    }
    ruleset
        .match_keys
        .iter()
        .map(|key| match_value(record, key))
        .collect::<Vec<_>>()
        .join("\u{1f}")
}

fn apply_rounding(value: i64, mode: &RoundingMode) -> i64 {
    match mode {
        RoundingMode::Exact => value,
        RoundingMode::Up => value,
        RoundingMode::Down => value,
    }
}

pub fn compute_variances(
    records_left: Vec<NormalizedRecord>,
    records_right: Vec<NormalizedRecord>,
    ruleset: Ruleset,
) -> Result<VarianceReport, serde_json::Error> {
    let left = canonicalize_records(records_left);
    let right = canonicalize_records(records_right);

    let mut left_map: HashMap<String, Vec<NormalizedRecord>> = HashMap::new();
    let mut right_map: HashMap<String, Vec<NormalizedRecord>> = HashMap::new();

    for record in left {
        left_map
            .entry(make_match_key(&record, &ruleset))
            .or_default()
            .push(record);
    }
    for record in right {
        right_map
            .entry(make_match_key(&record, &ruleset))
            .or_default()
            .push(record);
    }

    let mut all_keys = left_map
        .keys()
        .chain(right_map.keys())
        .cloned()
        .collect::<Vec<_>>();
    all_keys.sort();
    all_keys.dedup();

    let mut variances = Vec::new();

    for key in all_keys {
        let left_records = left_map.remove(&key).unwrap_or_default();
        let right_records = right_map.remove(&key).unwrap_or_default();

        let max_len = left_records.len().max(right_records.len());
        for idx in 0..max_len {
            let left_record = left_records.get(idx);
            let right_record = right_records.get(idx);

            match (left_record, right_record) {
                (Some(left_record), Some(right_record)) => {
                    let delta = left_record
                        .amount_minor_units
                        .saturating_sub(right_record.amount_minor_units);
                    let rounded_delta = apply_rounding(delta, &ruleset.rounding_mode);
                    let abs_delta = rounded_delta.saturating_abs();

                    if abs_delta > ruleset.tolerance_minor_units {
                        let variance = build_variance(
                            VarianceType::AmountDelta,
                            Severity::Warning,
                            Some(left_record.record_id.clone()),
                            Some(right_record.record_id.clone()),
                            Some(rounded_delta),
                            format!(
                                "Amount delta {} exceeds tolerance {}. Timezone rule {}.",
                                rounded_delta, ruleset.tolerance_minor_units, ruleset.timezone
                            ),
                        )?;
                        variances.push(variance);
                    }

                    for key in &ruleset.compare_keys {
                        let left_value = match_value(left_record, key);
                        let right_value = match_value(right_record, key);
                        if left_value != right_value {
                            let variance = build_variance(
                                VarianceType::AttributeMismatch,
                                Severity::Info,
                                Some(left_record.record_id.clone()),
                                Some(right_record.record_id.clone()),
                                None,
                                format!(
                                    "Mismatch on {} (left: {}, right: {}).",
                                    key, left_value, right_value
                                ),
                            )?;
                            variances.push(variance);
                        }
                    }
                }
                (Some(left_record), None) => {
                    let variance = build_variance(
                        VarianceType::MissingRight,
                        Severity::Critical,
                        Some(left_record.record_id.clone()),
                        None,
                        None,
                        "Record present on left but missing on right.".to_string(),
                    )?;
                    variances.push(variance);
                }
                (None, Some(right_record)) => {
                    let variance = build_variance(
                        VarianceType::MissingLeft,
                        Severity::Critical,
                        None,
                        Some(right_record.record_id.clone()),
                        None,
                        "Record present on right but missing on left.".to_string(),
                    )?;
                    variances.push(variance);
                }
                (None, None) => {}
            }
        }
    }

    variances.sort_by(|a, b| {
        (
            &a.variance_type,
            &a.left_record_id,
            &a.right_record_id,
            &a.amount_delta_minor_units,
            &a.rationale,
        )
            .cmp(&(
                &b.variance_type,
                &b.left_record_id,
                &b.right_record_id,
                &b.amount_delta_minor_units,
                &b.rationale,
            ))
    });

    let summary_hash = hash_json(&variances)?;

    Ok(VarianceReport {
        variances,
        summary_hash,
        schema_version: SCHEMA_VERSION.to_string(),
    })
}

fn build_variance(
    variance_type: VarianceType,
    severity: Severity,
    left_record_id: Option<String>,
    right_record_id: Option<String>,
    amount_delta_minor_units: Option<i64>,
    rationale: String,
) -> Result<Variance, serde_json::Error> {
    let mut variance = Variance {
        variance_id: String::new(),
        variance_type,
        severity,
        left_record_id,
        right_record_id,
        amount_delta_minor_units,
        rationale,
        schema_version: SCHEMA_VERSION.to_string(),
    };
    let variance_id = hash_json(&variance)?;
    variance.variance_id = variance_id;
    Ok(variance)
}

fn hash_json_with_alg<T: Serialize>(
    value: &T,
    algorithm: HashAlgorithm,
) -> Result<String, serde_json::Error> {
    let bytes = canonical_json_bytes(value)?;
    Ok(hash_bytes_with_alg(&bytes, algorithm))
}

/// Computes the deterministic canonical signing payload for an EvidenceManifest
/// (excludes `pqc_attestation` itself so the signature commits to all manifest fields).
pub fn canonical_manifest_signing_payload(
    manifest: &EvidenceManifest,
) -> Result<Vec<u8>, serde_json::Error> {
    let mut unsigned = manifest.clone();
    unsigned.pqc_attestation = None;
    canonical_json_bytes(&unsigned)
}

pub fn compute_manifest(
    records_left: &[NormalizedRecord],
    records_right: &[NormalizedRecord],
    ruleset: &Ruleset,
    variance_report: &VarianceReport,
) -> Result<EvidenceManifest, serde_json::Error> {
    let left_hash = hash_json(&canonicalize_records(records_left.to_vec()))?;
    let right_hash = hash_json(&canonicalize_records(records_right.to_vec()))?;
    let ruleset_hash = hash_json(ruleset)?;
    let report_hash = hash_json(variance_report)?;

    let mut input_hashes = BTreeMap::new();
    input_hashes.insert("records_left".to_string(), left_hash.clone());
    input_hashes.insert("records_right".to_string(), right_hash.clone());

    let mut output_hashes = BTreeMap::new();
    output_hashes.insert("variance_report".to_string(), report_hash.clone());

    let files = vec![
        ManifestFile {
            path: "records-left.json".to_string(),
            sha256: left_hash,
            role: "input".to_string(),
            digest: None,
        },
        ManifestFile {
            path: "records-right.json".to_string(),
            sha256: right_hash,
            role: "input".to_string(),
            digest: None,
        },
        ManifestFile {
            path: "ruleset.json".to_string(),
            sha256: ruleset_hash.clone(),
            role: "ruleset".to_string(),
            digest: None,
        },
        ManifestFile {
            path: "variance-report.json".to_string(),
            sha256: report_hash,
            role: "output".to_string(),
            digest: None,
        },
    ];

    Ok(EvidenceManifest {
        input_hashes,
        ruleset_hash,
        output_hashes,
        files,
        kernel_version: env!("CARGO_PKG_VERSION").to_string(),
        deterministic_statement: "Deterministic outputs use stable ordering, explicit rounding modes, and explicit timezone handling. This surfaces discrepancies rather than fixing them.".to_string(),
        schema_version: SCHEMA_VERSION.to_string(),
        hash_algorithm: None,
        signature_suite: None,
        pqc_attestation: None,
    })
}

/// Computes a crypto-agile v2 EvidenceManifest using SHA-256, SHA-384, or SHA-512 digests.
pub fn compute_manifest_v2(
    records_left: &[NormalizedRecord],
    records_right: &[NormalizedRecord],
    ruleset: &Ruleset,
    variance_report: &VarianceReport,
    hash_algorithm: HashAlgorithm,
) -> Result<EvidenceManifest, serde_json::Error> {
    let left_canonical = canonicalize_records(records_left.to_vec());
    let right_canonical = canonicalize_records(records_right.to_vec());

    let left_sha256 = hash_json(&left_canonical)?;
    let right_sha256 = hash_json(&right_canonical)?;
    let ruleset_sha256 = hash_json(ruleset)?;
    let report_sha256 = hash_json(variance_report)?;

    let left_digest = hash_json_with_alg(&left_canonical, hash_algorithm)?;
    let right_digest = hash_json_with_alg(&right_canonical, hash_algorithm)?;
    let ruleset_digest = hash_json_with_alg(ruleset, hash_algorithm)?;
    let report_digest = hash_json_with_alg(variance_report, hash_algorithm)?;

    let mut input_hashes = BTreeMap::new();
    input_hashes.insert("records_left".to_string(), left_digest.clone());
    input_hashes.insert("records_right".to_string(), right_digest.clone());

    let mut output_hashes = BTreeMap::new();
    output_hashes.insert("variance_report".to_string(), report_digest.clone());

    let files = vec![
        ManifestFile {
            path: "records-left.json".to_string(),
            sha256: left_sha256,
            role: "input".to_string(),
            digest: Some(left_digest),
        },
        ManifestFile {
            path: "records-right.json".to_string(),
            sha256: right_sha256,
            role: "input".to_string(),
            digest: Some(right_digest),
        },
        ManifestFile {
            path: "ruleset.json".to_string(),
            sha256: ruleset_sha256,
            role: "ruleset".to_string(),
            digest: Some(ruleset_digest.clone()),
        },
        ManifestFile {
            path: "variance-report.json".to_string(),
            sha256: report_sha256,
            role: "output".to_string(),
            digest: Some(report_digest),
        },
    ];

    Ok(EvidenceManifest {
        input_hashes,
        ruleset_hash: ruleset_digest,
        output_hashes,
        files,
        kernel_version: env!("CARGO_PKG_VERSION").to_string(),
        deterministic_statement: "Deterministic outputs use stable ordering, explicit rounding modes, and explicit timezone handling. This surfaces discrepancies rather than fixing them.".to_string(),
        schema_version: SCHEMA_VERSION_V2.to_string(),
        hash_algorithm: Some(hash_algorithm),
        signature_suite: None,
        pqc_attestation: None,
    })
}

pub fn verify_manifest(manifest: &EvidenceManifest, files: &[NamedFile]) -> VerificationResult {
    let mut mismatches = Vec::new();
    let hash_algorithm = manifest.hash_algorithm.unwrap_or(HashAlgorithm::Sha256);
    let mut sha256_map: HashMap<String, String> = HashMap::new();
    let mut agile_map: HashMap<String, String> = HashMap::new();

    for file in files {
        sha256_map.insert(file.path.clone(), hash_bytes(&file.bytes));
        agile_map.insert(
            file.path.clone(),
            hash_bytes_with_alg(&file.bytes, hash_algorithm),
        );
    }

    if manifest.schema_version != SCHEMA_VERSION && manifest.schema_version != SCHEMA_VERSION_V2 {
        mismatches.push(VerificationMismatch {
            path: "manifest.json".to_string(),
            expected: Some(SCHEMA_VERSION.to_string()),
            actual: Some(manifest.schema_version.clone()),
            reason: "Unsupported manifest schema version".to_string(),
        });
    }

    for entry in &manifest.files {
        match sha256_map.get(&entry.path) {
            Some(actual) if actual == &entry.sha256 => {}
            Some(actual) => mismatches.push(VerificationMismatch {
                path: entry.path.clone(),
                expected: Some(entry.sha256.clone()),
                actual: Some(actual.clone()),
                reason: "Hash mismatch".to_string(),
            }),
            None => mismatches.push(VerificationMismatch {
                path: entry.path.clone(),
                expected: Some(entry.sha256.clone()),
                actual: None,
                reason: "Missing file".to_string(),
            }),
        }

        if let Some(expected_digest) = &entry.digest {
            if let Some(actual_digest) = agile_map.get(&entry.path) {
                if actual_digest != expected_digest {
                    mismatches.push(VerificationMismatch {
                        path: entry.path.clone(),
                        expected: Some(expected_digest.clone()),
                        actual: Some(actual_digest.clone()),
                        reason: format!("Crypto-agile {} digest mismatch", hash_algorithm.as_str()),
                    });
                }
            }
        }
    }

    let declared_paths: HashSet<String> = manifest
        .files
        .iter()
        .map(|file| file.path.clone())
        .collect();
    for path in sha256_map.keys() {
        if !declared_paths.contains(path) {
            mismatches.push(VerificationMismatch {
                path: path.clone(),
                expected: None,
                actual: sha256_map.get(path).cloned(),
                reason: "Unexpected file".to_string(),
            });
        }
    }

    if let Some(attestation) = &manifest.pqc_attestation {
        match canonical_manifest_signing_payload(manifest) {
            Ok(payload) => {
                let req = PqcVerificationRequest {
                    algorithm: attestation.algorithm,
                    public_key_hex: attestation.public_key_hex.clone(),
                    signature_hex: attestation.signature_hex.clone(),
                    message: None,
                    message_hex: Some(hex::encode(payload)),
                    context: attestation.context.clone(),
                };
                let pqc_res = verify_pqc_request(&req);
                if !pqc_res.valid {
                    mismatches.push(VerificationMismatch {
                        path: "manifest.json#pqc_attestation".to_string(),
                        expected: Some(attestation.algorithm.as_str().to_string()),
                        actual: Some("invalid_signature".to_string()),
                        reason: pqc_res.error.unwrap_or_else(|| {
                            "Post-quantum attestation verification failed".to_string()
                        }),
                    });
                }
            }
            Err(err) => {
                mismatches.push(VerificationMismatch {
                    path: "manifest.json#pqc_attestation".to_string(),
                    expected: Some("canonical_json".to_string()),
                    actual: None,
                    reason: format!("Failed to serialize manifest for PQC verification: {err}"),
                });
            }
        }
    }

    mismatches.sort_by(|a, b| {
        (a.path.clone(), a.reason.clone()).cmp(&(b.path.clone(), b.reason.clone()))
    });

    VerificationResult {
        success: mismatches.is_empty(),
        mismatches,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_json_uses_ecmascript_number_serialization() {
        assert_eq!(
            canonical_json_bytes(&1e20_f64).unwrap(),
            b"100000000000000000000"
        );
        assert_eq!(canonical_json_bytes(&1e21_f64).unwrap(), b"1e+21");
        assert_eq!(canonical_json_bytes(&1e-6_f64).unwrap(), b"0.000001");
        assert_eq!(canonical_json_bytes(&1e-7_f64).unwrap(), b"1e-7");
        assert_eq!(canonical_json_bytes(&-0.0_f64).unwrap(), b"0");
        assert_eq!(
            canonical_json_bytes(&333_333_333.333_333_3_f64).unwrap(),
            b"333333333.3333333"
        );
    }
    use pretty_assertions::assert_eq;

    fn sample_records() -> (Vec<NormalizedRecord>, Vec<NormalizedRecord>) {
        let left = vec![NormalizedRecord {
            record_id: "left-1".to_string(),
            source: "ledger-a".to_string(),
            timestamp: "2024-01-01T00:00:00Z".to_string(),
            amount_minor_units: 1050,
            currency: "USD".to_string(),
            attributes: BTreeMap::from([
                ("invoice".to_string(), "INV-1".to_string()),
                ("region".to_string(), "us".to_string()),
            ]),
            schema_version: SCHEMA_VERSION.to_string(),
        }];

        let right = vec![NormalizedRecord {
            record_id: "right-1".to_string(),
            source: "ledger-b".to_string(),
            timestamp: "2024-01-01T00:00:00Z".to_string(),
            amount_minor_units: 1000,
            currency: "USD".to_string(),
            attributes: BTreeMap::from([
                ("invoice".to_string(), "INV-1".to_string()),
                ("region".to_string(), "us".to_string()),
            ]),
            schema_version: SCHEMA_VERSION.to_string(),
        }];

        (left, right)
    }

    fn sample_ruleset() -> Ruleset {
        Ruleset {
            match_keys: vec!["invoice".to_string()],
            compare_keys: vec!["region".to_string()],
            tolerance_minor_units: 10,
            rounding_mode: RoundingMode::Exact,
            timezone: "UTC".to_string(),
            schema_version: SCHEMA_VERSION.to_string(),
        }
    }

    #[test]
    fn determinism_for_variance_report() {
        let (left, right) = sample_records();
        let ruleset = sample_ruleset();

        let report_a = compute_variances(left.clone(), right.clone(), ruleset.clone()).unwrap();
        let report_b = compute_variances(left, right, ruleset).unwrap();

        assert_eq!(report_a.summary_hash, report_b.summary_hash);
        assert_eq!(report_a.variances, report_b.variances);
    }

    #[test]
    fn manifest_hashes_are_stable() {
        let (left, right) = sample_records();
        let ruleset = sample_ruleset();
        let report = compute_variances(left.clone(), right.clone(), ruleset.clone()).unwrap();

        let manifest_a = compute_manifest(&left, &right, &ruleset, &report).unwrap();
        let manifest_b = compute_manifest(&left, &right, &ruleset, &report).unwrap();

        assert_eq!(manifest_a.ruleset_hash, manifest_b.ruleset_hash);
        assert_eq!(manifest_a.input_hashes, manifest_b.input_hashes);
        assert_eq!(manifest_a.output_hashes, manifest_b.output_hashes);
    }
}
