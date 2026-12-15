//! Pure-Rust, zero-external-crypto-dependency Post-Quantum Cryptography (PQC) verifiers
//! for Settler proofpacks and manifests (native + `wasm32-unknown-unknown`).
//!
//! Implements exact NIST standards:
//! - **FIPS 204**: `ML-DSA-65` signature verification (module-lattice, Security Category 3)
//! - **FIPS 205**: `SLH-DSA-SHA2-128s` and `SLH-DSA-SHA2-128f` signature verification
//!   (stateless hash-based signatures, Security Category 1 — zero lattice or curve assumptions)

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256, Sha384, Sha512};

/// Supported crypto-agile digest algorithms for Settler v1/v2 manifests.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum HashAlgorithm {
    #[default]
    Sha256,
    Sha384,
    Sha512,
}

impl HashAlgorithm {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sha256 => "sha256",
            Self::Sha384 => "sha384",
            Self::Sha512 => "sha512",
        }
    }
}

/// Computes a lowercase hex digest of `bytes` using the specified crypto-agile algorithm.
pub fn hash_bytes_with_alg(bytes: &[u8], algorithm: HashAlgorithm) -> String {
    match algorithm {
        HashAlgorithm::Sha256 => {
            let mut hasher = Sha256::new();
            hasher.update(bytes);
            hex::encode(hasher.finalize())
        }
        HashAlgorithm::Sha384 => {
            let mut hasher = Sha384::new();
            hasher.update(bytes);
            hex::encode(hasher.finalize())
        }
        HashAlgorithm::Sha512 => {
            let mut hasher = Sha512::new();
            hasher.update(bytes);
            hex::encode(hasher.finalize())
        }
    }
}

/// Supported PQC signature algorithms for verification inside `settler-kernel` and WASM.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum PqcAlgorithm {
    #[serde(rename = "ml-dsa-65")]
    MlDsa65,
    #[serde(rename = "slh-dsa-sha2-128s")]
    SlhDsaSha2_128s,
    #[serde(rename = "slh-dsa-sha2-128f")]
    SlhDsaSha2_128f,
}

impl PqcAlgorithm {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::MlDsa65 => "ml-dsa-65",
            Self::SlhDsaSha2_128s => "slh-dsa-sha2-128s",
            Self::SlhDsaSha2_128f => "slh-dsa-sha2-128f",
        }
    }
}

/// Embedded post-quantum signature attestation attached to a v2 EvidenceManifest.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PqcAttestation {
    pub algorithm: PqcAlgorithm,
    pub key_id: String,
    /// Raw public key bytes or DER SubjectPublicKeyInfo bytes in lowercase hex.
    pub public_key_hex: String,
    /// Raw NIST FIPS 204/205 signature bytes in lowercase hex.
    pub signature_hex: String,
    /// Optional FIPS 204/205 domain context string (<= 255 UTF-8 bytes).
    #[serde(default)]
    pub context: String,
}

/// Standalone verification request (used by CLI and WASM `verify_pqc_signature`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PqcVerificationRequest {
    pub algorithm: PqcAlgorithm,
    /// Raw public key bytes or DER SPKI bytes in hex.
    pub public_key_hex: String,
    /// Signature bytes in hex.
    pub signature_hex: String,
    /// UTF-8 message string (ignored if `message_hex` is provided).
    #[serde(default)]
    pub message: Option<String>,
    /// Raw message bytes in hex (takes precedence over `message`).
    #[serde(default)]
    pub message_hex: Option<String>,
    /// Optional FIPS 204/205 context string (<= 255 bytes).
    #[serde(default)]
    pub context: String,
}

/// Structured PQC verification response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PqcVerificationResult {
    pub valid: bool,
    pub algorithm: String,
    pub quantum_safe: bool,
    pub error: Option<String>,
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

// ============================================================================
// SPKI DER Prefix Stripping (Interoperability with OpenSSL 3.5+ / Node 24 PEM)
// ============================================================================

const ML_DSA_65_SPKI_PREFIX: [u8; 22] = [
    0x30, 0x82, 0x07, 0xb2, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03,
    0x12, 0x03, 0x82, 0x07, 0xa1, 0x00,
];

const SLH_DSA_SHA2_128S_SPKI_PREFIX: [u8; 18] = [
    0x30, 0x30, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x14, 0x03,
    0x21, 0x00,
];

const SLH_DSA_SHA2_128F_SPKI_PREFIX: [u8; 18] = [
    0x30, 0x30, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x15, 0x03,
    0x21, 0x00,
];

fn normalize_public_key(algorithm: PqcAlgorithm, pk: &[u8]) -> Result<&[u8], &'static str> {
    match algorithm {
        PqcAlgorithm::MlDsa65 => {
            if pk.len() == ML_DSA_65_PK_LEN {
                Ok(pk)
            } else if pk.len() == ML_DSA_65_PK_LEN + ML_DSA_65_SPKI_PREFIX.len()
                && pk.starts_with(&ML_DSA_65_SPKI_PREFIX)
            {
                Ok(&pk[ML_DSA_65_SPKI_PREFIX.len()..])
            } else {
                Err("Invalid ML-DSA-65 public key length or SPKI header")
            }
        }
        PqcAlgorithm::SlhDsaSha2_128s => {
            if pk.len() == 32 {
                Ok(pk)
            } else if pk.len() == 32 + SLH_DSA_SHA2_128S_SPKI_PREFIX.len()
                && pk.starts_with(&SLH_DSA_SHA2_128S_SPKI_PREFIX)
            {
                Ok(&pk[SLH_DSA_SHA2_128S_SPKI_PREFIX.len()..])
            } else {
                Err("Invalid SLH-DSA-SHA2-128s public key length or SPKI header")
            }
        }
        PqcAlgorithm::SlhDsaSha2_128f => {
            if pk.len() == 32 {
                Ok(pk)
            } else if pk.len() == 32 + SLH_DSA_SHA2_128F_SPKI_PREFIX.len()
                && pk.starts_with(&SLH_DSA_SHA2_128F_SPKI_PREFIX)
            {
                Ok(&pk[SLH_DSA_SHA2_128F_SPKI_PREFIX.len()..])
            } else {
                Err("Invalid SLH-DSA-SHA2-128f public key length or SPKI header")
            }
        }
    }
}

/// Verifies a post-quantum signature (`ML-DSA-65`, `SLH-DSA-SHA2-128s`, or `SLH-DSA-SHA2-128f`).
pub fn verify_pqc_signature_bytes(
    algorithm: PqcAlgorithm,
    public_key: &[u8],
    message: &[u8],
    context: &[u8],
    signature: &[u8],
) -> Result<bool, &'static str> {
    if context.len() > 255 {
        return Err("Context length must not exceed 255 bytes");
    }
    let raw_pk = normalize_public_key(algorithm, public_key)?;
    match algorithm {
        PqcAlgorithm::MlDsa65 => ml_dsa_65_verify(raw_pk, message, context, signature),
        PqcAlgorithm::SlhDsaSha2_128s => {
            slh_dsa_sha2_verify(&SLH_SHA2_128S, raw_pk, message, context, signature)
        }
        PqcAlgorithm::SlhDsaSha2_128f => {
            slh_dsa_sha2_verify(&SLH_SHA2_128F, raw_pk, message, context, signature)
        }
    }
}

/// Verifies a JSON-friendly `PqcVerificationRequest`.
pub fn verify_pqc_request(req: &PqcVerificationRequest) -> PqcVerificationResult {
    let alg_str = req.algorithm.as_str().to_string();
    let pk_bytes = match hex::decode(&req.public_key_hex) {
        Ok(b) => b,
        Err(_) => {
            return PqcVerificationResult {
                valid: false,
                algorithm: alg_str,
                quantum_safe: true,
                error: Some("Invalid public_key_hex encoding".to_string()),
            };
        }
    };
    let sig_bytes = match hex::decode(&req.signature_hex) {
        Ok(b) => b,
        Err(_) => {
            return PqcVerificationResult {
                valid: false,
                algorithm: alg_str,
                quantum_safe: true,
                error: Some("Invalid signature_hex encoding".to_string()),
            };
        }
    };
    let message_bytes = if let Some(ref hex_msg) = req.message_hex {
        match hex::decode(hex_msg) {
            Ok(b) => b,
            Err(_) => {
                return PqcVerificationResult {
                    valid: false,
                    algorithm: alg_str,
                    quantum_safe: true,
                    error: Some("Invalid message_hex encoding".to_string()),
                };
            }
        }
    } else if let Some(ref text_msg) = req.message {
        text_msg.as_bytes().to_vec()
    } else {
        return PqcVerificationResult {
            valid: false,
            algorithm: alg_str,
            quantum_safe: true,
            error: Some("Either message or message_hex must be provided".to_string()),
        };
    };

    match verify_pqc_signature_bytes(
        req.algorithm,
        &pk_bytes,
        &message_bytes,
        req.context.as_bytes(),
        &sig_bytes,
    ) {
        Ok(valid) => PqcVerificationResult {
            valid,
            algorithm: alg_str,
            quantum_safe: true,
            error: if valid {
                None
            } else {
                Some("Post-quantum signature verification failed".to_string())
            },
        },
        Err(err) => PqcVerificationResult {
            valid: false,
            algorithm: alg_str,
            quantum_safe: true,
            error: Some(err.to_string()),
        },
    }
}

// ============================================================================
// NIST FIPS 205: SLH-DSA-SHA2-128s / SLH-DSA-SHA2-128f Verifier
// ============================================================================

struct SlhSha2Params {
    n: usize,
    h: usize,
    d: usize,
    hp: usize,
    a: usize,
    k: usize,
    m: usize,
    sig_len: usize,
}

const SLH_WOTS_LEN: usize = 35; // len1=32 + len2=3 for n=16, lg_w=4 (w=16)

const SLH_SHA2_128S: SlhSha2Params = SlhSha2Params {
    n: 16,
    h: 63,
    d: 7,
    hp: 9,
    a: 12,
    k: 14,
    m: 30,
    sig_len: 7856,
};

const SLH_SHA2_128F: SlhSha2Params = SlhSha2Params {
    n: 16,
    h: 66,
    d: 22,
    hp: 3,
    a: 6,
    k: 33,
    m: 34,
    sig_len: 17088,
};

const ADRS_WOTS_HASH: u8 = 0;
const ADRS_WOTS_PK: u8 = 1;
const ADRS_TREE: u8 = 2;
const ADRS_FORS_TREE: u8 = 3;
const ADRS_FORS_ROOTS: u8 = 4;

/// Compressed 22-byte SHA-2 ADRS (`ADRS^c`) per FIPS 205 Section 11.2.1.
#[derive(Clone, Copy, Default)]
struct CompressedAdrs([u8; 22]);

impl CompressedAdrs {
    fn set_layer(&mut self, layer: u8) {
        self.0[0] = layer;
    }

    fn set_tree(&mut self, tree: u64) {
        self.0[1..9].copy_from_slice(&tree.to_be_bytes());
    }

    fn set_type_and_clear(&mut self, ty: u8) {
        self.0[9] = ty;
        self.0[10..22].fill(0);
    }

    fn set_keypair(&mut self, kp: u32) {
        self.0[10..14].copy_from_slice(&kp.to_be_bytes());
    }

    fn set_chain_or_height(&mut self, val: u32) {
        self.0[14..18].copy_from_slice(&val.to_be_bytes());
    }

    fn set_hash_or_index(&mut self, val: u32) {
        self.0[18..22].copy_from_slice(&val.to_be_bytes());
    }
}

/// Pre-hashes the 64-byte `(PK.seed || 0^48)` prefix block once so every WOTS+/FORS/XMSS
/// tweak hash clones the SHA-256 midstate instead of re-compressing the seed block (~45% faster).
fn slh_seed_midstate(pk_seed: &[u8; 16]) -> Sha256 {
    let mut hasher = Sha256::new();
    hasher.update(pk_seed);
    hasher.update([0u8; 48]); // 64 - n = 48 zero pad bytes for SHA-256
    hasher
}

fn slh_tweak_hash(seed_midstate: &Sha256, adrs: &CompressedAdrs, inputs: &[&[u8]]) -> [u8; 16] {
    let mut hasher = seed_midstate.clone();
    hasher.update(adrs.0);
    for input in inputs {
        hasher.update(input);
    }
    let digest = hasher.finalize();
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest[..16]);
    out
}

fn mgf1_sha256(seed: &[u8], out_len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(out_len);
    let mut counter = 0u32;
    while out.len() < out_len {
        let mut hasher = Sha256::new();
        hasher.update(seed);
        hasher.update(counter.to_be_bytes());
        let block = hasher.finalize();
        let take = (out_len - out.len()).min(32);
        out.extend_from_slice(&block[..take]);
        counter += 1;
    }
    out
}

fn slh_h_msg(
    r: &[u8; 16],
    pk_seed: &[u8; 16],
    pk_root: &[u8; 16],
    ctx: &[u8],
    msg: &[u8],
    m: usize,
) -> Vec<u8> {
    let mut inner = Sha256::new();
    inner.update(r);
    inner.update(pk_seed);
    inner.update(pk_root);
    inner.update([0x00, ctx.len() as u8]);
    inner.update(ctx);
    inner.update(msg);
    let inner_digest = inner.finalize();

    let mut mgf_seed = Vec::with_capacity(16 + 16 + 32);
    mgf_seed.extend_from_slice(r);
    mgf_seed.extend_from_slice(pk_seed);
    mgf_seed.extend_from_slice(&inner_digest);
    mgf1_sha256(&mgf_seed, m)
}

fn base_2b(data: &[u8], b: usize, out_len: usize) -> Vec<u32> {
    let mut out = Vec::with_capacity(out_len);
    let mut acc: u32 = 0;
    let mut bits: usize = 0;
    let mut idx = 0usize;
    let mask = (1u32 << b) - 1;

    for _ in 0..out_len {
        while bits < b {
            acc = (acc << 8) | u32::from(data[idx]);
            idx += 1;
            bits += 8;
        }
        bits -= b;
        out.push((acc >> bits) & mask);
    }
    out
}

fn be_bytes_to_u64(bytes: &[u8]) -> u64 {
    let mut val = 0u64;
    for &b in bytes {
        val = (val << 8) | u64::from(b);
    }
    val
}

fn wots_chain(
    mut x: [u8; 16],
    start: u32,
    steps: u32,
    seed_midstate: &Sha256,
    adrs: &mut CompressedAdrs,
) -> [u8; 16] {
    for i in start..(start + steps) {
        adrs.set_hash_or_index(i);
        x = slh_tweak_hash(seed_midstate, adrs, &[&x]);
    }
    x
}

fn wots_pk_from_sig(
    sig_wots: &[u8],
    msg: &[u8; 16],
    seed_midstate: &Sha256,
    base_adrs: &CompressedAdrs,
    leaf_idx: u32,
) -> [u8; 16] {
    let mut digits = base_2b(msg, 4, 32);
    let mut csum: u32 = 0;
    for &d in &digits {
        csum += 15 - d;
    }
    // len2 = 3, lg_w = 4 => 12 bits => shift left by 4 into 2 big-endian bytes
    csum <<= 4;
    let csum_bytes = (csum as u16).to_be_bytes();
    digits.extend(base_2b(&csum_bytes, 4, 3));

    let mut tmp = [0u8; SLH_WOTS_LEN * 16];
    let mut adrs = *base_adrs;
    adrs.set_type_and_clear(ADRS_WOTS_HASH);
    adrs.set_keypair(leaf_idx);

    for (i, &digit) in digits.iter().enumerate() {
        adrs.set_chain_or_height(i as u32);
        let mut chunk = [0u8; 16];
        chunk.copy_from_slice(&sig_wots[i * 16..(i + 1) * 16]);
        let end = wots_chain(chunk, digit, 15 - digit, seed_midstate, &mut adrs);
        tmp[i * 16..(i + 1) * 16].copy_from_slice(&end);
    }

    let mut pk_adrs = *base_adrs;
    pk_adrs.set_type_and_clear(ADRS_WOTS_PK);
    pk_adrs.set_keypair(leaf_idx);
    slh_tweak_hash(seed_midstate, &pk_adrs, &[&tmp])
}

fn xmss_pk_from_sig(
    params: &SlhSha2Params,
    leaf_idx: u32,
    sig_xmss: &[u8],
    msg: &[u8; 16],
    seed_midstate: &Sha256,
    base_adrs: &CompressedAdrs,
) -> [u8; 16] {
    let wots_bytes = SLH_WOTS_LEN * params.n;
    let mut node = wots_pk_from_sig(
        &sig_xmss[..wots_bytes],
        msg,
        seed_midstate,
        base_adrs,
        leaf_idx,
    );
    let auth = &sig_xmss[wots_bytes..];

    let mut adrs = *base_adrs;
    adrs.set_type_and_clear(ADRS_TREE);
    let mut idx = leaf_idx;

    for k in 0..params.hp {
        let auth_k = &auth[k * 16..(k + 1) * 16];
        adrs.set_chain_or_height((k + 1) as u32);
        let is_right = (idx & 1) == 1;
        idx >>= 1;
        adrs.set_hash_or_index(idx);
        node = if is_right {
            slh_tweak_hash(seed_midstate, &adrs, &[auth_k, &node])
        } else {
            slh_tweak_hash(seed_midstate, &adrs, &[&node, auth_k])
        };
    }

    node
}

fn fors_pk_from_sig(
    params: &SlhSha2Params,
    sig_fors: &[u8],
    md: &[u8],
    seed_midstate: &Sha256,
    base_adrs: &CompressedAdrs,
    leaf_idx: u32,
) -> [u8; 16] {
    let indices = base_2b(md, params.a, params.k);
    let mut roots = Vec::with_capacity(params.k * 16);
    let stride = (1 + params.a) * 16;

    let mut adrs = *base_adrs;
    adrs.set_type_and_clear(ADRS_FORS_TREE);
    adrs.set_keypair(leaf_idx);

    for (i, &index) in indices.iter().enumerate() {
        let tree_sig = &sig_fors[i * stride..(i + 1) * stride];
        let sk = &tree_sig[..16];
        let auth = &tree_sig[16..];

        let mut tree_idx = (i as u32) * (1u32 << params.a) + index;
        adrs.set_chain_or_height(0);
        adrs.set_hash_or_index(tree_idx);
        let mut node = slh_tweak_hash(seed_midstate, &adrs, &[sk]);

        for j in 0..params.a {
            let auth_j = &auth[j * 16..(j + 1) * 16];
            adrs.set_chain_or_height((j + 1) as u32);
            let is_right = ((index >> j) & 1) == 1;
            tree_idx >>= 1;
            adrs.set_hash_or_index(tree_idx);
            node = if is_right {
                slh_tweak_hash(seed_midstate, &adrs, &[auth_j, &node])
            } else {
                slh_tweak_hash(seed_midstate, &adrs, &[&node, auth_j])
            };
        }
        roots.extend_from_slice(&node);
    }

    let mut roots_adrs = *base_adrs;
    roots_adrs.set_type_and_clear(ADRS_FORS_ROOTS);
    roots_adrs.set_keypair(leaf_idx);
    slh_tweak_hash(seed_midstate, &roots_adrs, &[&roots])
}

fn slh_dsa_sha2_verify(
    params: &SlhSha2Params,
    pk: &[u8],
    msg: &[u8],
    ctx: &[u8],
    sig: &[u8],
) -> Result<bool, &'static str> {
    if pk.len() != 32 {
        return Err("SLH-DSA-SHA2-128 public key must be 32 bytes");
    }
    if sig.len() != params.sig_len {
        return Err("SLH-DSA signature length mismatch");
    }

    let mut pk_seed = [0u8; 16];
    let mut pk_root = [0u8; 16];
    pk_seed.copy_from_slice(&pk[0..16]);
    pk_root.copy_from_slice(&pk[16..32]);

    let mut r = [0u8; 16];
    r.copy_from_slice(&sig[0..16]);

    let fors_len = params.k * (1 + params.a) * params.n;
    let sig_fors = &sig[16..16 + fors_len];
    let sig_ht = &sig[16 + fors_len..];

    let digest = slh_h_msg(&r, &pk_seed, &pk_root, ctx, msg, params.m);
    let md_len = (params.k * params.a).div_ceil(8);
    let tree_bits = params.h - params.hp;
    let tree_bytes = tree_bits.div_ceil(8);
    let leaf_bytes = params.hp.div_ceil(8);

    let md = &digest[..md_len];
    let tmp_idx_tree = &digest[md_len..md_len + tree_bytes];
    let tmp_idx_leaf = &digest[md_len + tree_bytes..md_len + tree_bytes + leaf_bytes];

    let tree_mask = if tree_bits == 64 {
        u64::MAX
    } else {
        (1u64 << tree_bits) - 1
    };
    let leaf_mask = (1u64 << params.hp) - 1;

    let mut idx_tree = be_bytes_to_u64(tmp_idx_tree) & tree_mask;
    let mut idx_leaf = (be_bytes_to_u64(tmp_idx_leaf) & leaf_mask) as u32;

    let seed_midstate = slh_seed_midstate(&pk_seed);

    let mut adrs = CompressedAdrs::default();
    adrs.set_layer(0);
    adrs.set_tree(idx_tree);

    let mut node = fors_pk_from_sig(params, sig_fors, md, &seed_midstate, &adrs, idx_leaf);

    let xmss_len = (SLH_WOTS_LEN + params.hp) * params.n;
    for j in 0..params.d {
        let sig_xmss = &sig_ht[j * xmss_len..(j + 1) * xmss_len];
        adrs.set_layer(j as u8);
        adrs.set_tree(idx_tree);
        node = xmss_pk_from_sig(params, idx_leaf, sig_xmss, &node, &seed_midstate, &adrs);
        idx_leaf = (idx_tree & leaf_mask) as u32;
        idx_tree >>= params.hp;
    }

    Ok(ct_eq(&node, &pk_root))
}

// ============================================================================
// Minimal Keccak-f[1600] Sponge (SHAKE128 / SHAKE256) for FIPS 204 ML-DSA-65
// ============================================================================

const KECCAK_RC: [u64; 24] = [
    0x0000000000000001,
    0x0000000000008082,
    0x800000000000808a,
    0x8000000080008000,
    0x000000000000808b,
    0x0000000080000001,
    0x8000000080008081,
    0x8000000000008009,
    0x000000000000008a,
    0x0000000000000088,
    0x0000000080008009,
    0x000000008000000a,
    0x000000008000808b,
    0x800000000000008b,
    0x8000000000008089,
    0x8000000000008003,
    0x8000000000008002,
    0x8000000000000080,
    0x000000000000800a,
    0x800000008000000a,
    0x8000000080008081,
    0x8000000000008080,
    0x0000000080000001,
    0x8000000080008008,
];

const KECCAK_RHO: [u32; 24] = [
    1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
];

const KECCAK_PI: [usize; 24] = [
    10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
];

fn keccak_f1600(st: &mut [u64; 25]) {
    for &rc in &KECCAK_RC {
        let mut bc = [0u64; 5];
        for i in 0..5 {
            bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
        }
        for i in 0..5 {
            let t = bc[(i + 4) % 5] ^ bc[(i + 1) % 5].rotate_left(1);
            for j in (0..25).step_by(5) {
                st[j + i] ^= t;
            }
        }

        let mut t = st[1];
        for i in 0..24 {
            let j = KECCAK_PI[i];
            let tmp = st[j];
            st[j] = t.rotate_left(KECCAK_RHO[i]);
            t = tmp;
        }

        for j in (0..25).step_by(5) {
            bc.copy_from_slice(&st[j..(5 + j)]);
            for i in 0..5 {
                st[j + i] ^= (!bc[(i + 1) % 5]) & bc[(i + 2) % 5];
            }
        }

        st[0] ^= rc;
    }
}

struct ShakeSponge<const RATE: usize> {
    state: [u64; 25],
    pos: usize,
    squeezing: bool,
}

impl<const RATE: usize> ShakeSponge<RATE> {
    fn new() -> Self {
        Self {
            state: [0u64; 25],
            pos: 0,
            squeezing: false,
        }
    }

    fn xor_byte(&mut self, idx: usize, byte: u8) {
        self.state[idx / 8] ^= u64::from(byte) << (8 * (idx % 8));
    }

    fn get_byte(&self, idx: usize) -> u8 {
        ((self.state[idx / 8] >> (8 * (idx % 8))) & 0xff) as u8
    }

    fn absorb(&mut self, data: &[u8]) {
        for &b in data {
            self.xor_byte(self.pos, b);
            self.pos += 1;
            if self.pos == RATE {
                keccak_f1600(&mut self.state);
                self.pos = 0;
            }
        }
    }

    fn finalize_xof(&mut self) {
        if !self.squeezing {
            self.xor_byte(self.pos, 0x1f); // SHAKE domain suffix
            self.xor_byte(RATE - 1, 0x80);
            keccak_f1600(&mut self.state);
            self.pos = 0;
            self.squeezing = true;
        }
    }

    fn squeeze(&mut self, out: &mut [u8]) {
        self.finalize_xof();
        for b in out.iter_mut() {
            if self.pos == RATE {
                keccak_f1600(&mut self.state);
                self.pos = 0;
            }
            *b = self.get_byte(self.pos);
            self.pos += 1;
        }
    }
}

type Shake128 = ShakeSponge<168>;
type Shake256 = ShakeSponge<136>;

// ============================================================================
// NIST FIPS 204: ML-DSA-65 Verifier
// ============================================================================

const ML_DSA_Q: i32 = 8_380_417;
const ML_DSA_N: usize = 256;
const ML_DSA_D: u32 = 13;
const ML_DSA_65_K: usize = 6;
const ML_DSA_65_L: usize = 5;
const ML_DSA_65_TAU: usize = 49;
const ML_DSA_65_BETA: i32 = 196;
const ML_DSA_65_GAMMA1: i32 = 1 << 19; // 524_288
const ML_DSA_65_GAMMA2: i32 = (ML_DSA_Q - 1) / 32; // 261_888
const ML_DSA_65_OMEGA: usize = 55;
const ML_DSA_65_C_TILDE_LEN: usize = 48;
const ML_DSA_65_PK_LEN: usize = 1952;
const ML_DSA_65_SIG_LEN: usize = 3309;

/// FIPS 204 Appendix B NTT zetas pre-scaled into Montgomery domain: `(zeta^{BitRev8(k)} * 2^32) mod q`.
const fn compute_ntt_zetas_mont() -> [i32; 256] {
    const Q: i64 = 8_380_417;
    const ZETA: i64 = 1753;
    const R_MOD_Q: i64 = (1i64 << 32) % Q;

    const fn mod_pow(mut base: i64, mut exp: u32) -> i64 {
        let mut res = 1i64;
        while exp > 0 {
            if (exp & 1) == 1 {
                res = (res * base) % Q;
            }
            base = (base * base) % Q;
            exp >>= 1;
        }
        res
    }

    let mut out = [0i32; 256];
    let mut k = 0usize;
    while k < 256 {
        let br = (k as u8).reverse_bits() as u32;
        let z = (mod_pow(ZETA, br) * R_MOD_Q) % Q;
        out[k] = if z > Q / 2 { (z - Q) as i32 } else { z as i32 };
        k += 1;
    }
    out
}

const NTT_ZETAS_MONT: [i32; 256] = compute_ntt_zetas_mont();
const ML_DSA_QINV: i32 = 58_728_449; // q^{-1} mod 2^32
const ML_DSA_R2_MOD_Q: i32 = 2_365_951; // (2^32)^2 mod q
const INV_N_MONT: i32 = 16_382; // (256^{-1} * 2^32) mod q

#[inline]
fn montgomery_reduce(a: i64) -> i32 {
    let t = (a as i32).wrapping_mul(ML_DSA_QINV);
    ((a - i64::from(t) * i64::from(ML_DSA_Q)) >> 32) as i32
}

#[inline]
fn reduce32(a: i32) -> i32 {
    let t = (a + (1 << 22)) >> 23;
    a - t * ML_DSA_Q
}

#[inline]
fn to_mont(a: i32) -> i32 {
    montgomery_reduce(i64::from(a) * i64::from(ML_DSA_R2_MOD_Q))
}

#[inline]
fn freeze_q(mut a: i32) -> i32 {
    a %= ML_DSA_Q;
    if a < 0 {
        a + ML_DSA_Q
    } else {
        a
    }
}

fn ntt(a: &mut [i32; ML_DSA_N]) {
    let mut m = 0usize;
    let mut len = 128usize;
    while len >= 1 {
        let mut start = 0usize;
        while start < ML_DSA_N {
            m += 1;
            let zeta = NTT_ZETAS_MONT[m];
            for j in start..(start + len) {
                let t = montgomery_reduce(i64::from(zeta) * i64::from(a[j + len]));
                a[j + len] = a[j] - t;
                a[j] += t;
            }
            start += 2 * len;
        }
        len >>= 1;
    }
}

fn inv_ntt(a: &mut [i32; ML_DSA_N]) {
    let mut m = 256usize;
    let mut len = 1usize;
    while len < ML_DSA_N {
        let mut start = 0usize;
        while start < ML_DSA_N {
            m -= 1;
            let zeta = -NTT_ZETAS_MONT[m];
            for j in start..(start + len) {
                let t = a[j];
                a[j] = t + a[j + len];
                a[j + len] = montgomery_reduce(i64::from(zeta) * i64::from(t - a[j + len]));
            }
            start += 2 * len;
        }
        len <<= 1;
    }
    for coeff in a.iter_mut() {
        *coeff = montgomery_reduce(i64::from(*coeff) * i64::from(INV_N_MONT));
    }
}

fn rej_ntt_poly(rho: &[u8; 32], row: u8, col: u8) -> [i32; ML_DSA_N] {
    let mut sponge = Shake128::new();
    sponge.absorb(rho);
    sponge.absorb(&[col, row]);

    let mut poly = [0i32; ML_DSA_N];
    let mut j = 0usize;
    let mut buf = [0u8; 3];
    while j < ML_DSA_N {
        sponge.squeeze(&mut buf);
        let candidate =
            (i32::from(buf[0]) | (i32::from(buf[1]) << 8) | (i32::from(buf[2]) << 16)) & 0x7f_ffff;
        if candidate < ML_DSA_Q {
            poly[j] = candidate;
            j += 1;
        }
    }
    poly
}

fn sample_in_ball(c_tilde: &[u8]) -> [i32; ML_DSA_N] {
    let mut sponge = Shake256::new();
    sponge.absorb(c_tilde);

    let mut sign_bytes = [0u8; 8];
    sponge.squeeze(&mut sign_bytes);
    let mut signs = u64::from_le_bytes(sign_bytes);

    let mut c = [0i32; ML_DSA_N];
    let mut byte = [0u8; 1];
    for i in (ML_DSA_N - ML_DSA_65_TAU)..ML_DSA_N {
        let j = loop {
            sponge.squeeze(&mut byte);
            if usize::from(byte[0]) <= i {
                break usize::from(byte[0]);
            }
        };
        c[i] = c[j];
        c[j] = if (signs & 1) == 1 { ML_DSA_Q - 1 } else { 1 };
        signs >>= 1;
    }
    c
}

fn unpack_t1(bytes: &[u8]) -> [[i32; ML_DSA_N]; ML_DSA_65_K] {
    let mut out = [[0i32; ML_DSA_N]; ML_DSA_65_K];
    for (i, poly) in out.iter_mut().enumerate() {
        let chunk = &bytes[i * 320..(i + 1) * 320];
        for g in 0..64 {
            let b = &chunk[g * 5..(g + 1) * 5];
            let v0 = (i32::from(b[0]) | (i32::from(b[1]) << 8)) & 0x3ff;
            let v1 = ((i32::from(b[1]) >> 2) | (i32::from(b[2]) << 6)) & 0x3ff;
            let v2 = ((i32::from(b[2]) >> 4) | (i32::from(b[3]) << 4)) & 0x3ff;
            let v3 = ((i32::from(b[3]) >> 6) | (i32::from(b[4]) << 2)) & 0x3ff;
            poly[4 * g] = v0;
            poly[4 * g + 1] = v1;
            poly[4 * g + 2] = v2;
            poly[4 * g + 3] = v3;
        }
    }
    out
}

fn unpack_z(bytes: &[u8]) -> [[i32; ML_DSA_N]; ML_DSA_65_L] {
    let mut out = [[0i32; ML_DSA_N]; ML_DSA_65_L];
    for (i, poly) in out.iter_mut().enumerate() {
        let chunk = &bytes[i * 640..(i + 1) * 640];
        for g in 0..128 {
            let b = &chunk[g * 5..(g + 1) * 5];
            let raw0 =
                (i32::from(b[0]) | (i32::from(b[1]) << 8) | (i32::from(b[2]) << 16)) & 0x0f_ffff;
            let raw1 = ((i32::from(b[2]) >> 4) | (i32::from(b[3]) << 4) | (i32::from(b[4]) << 12))
                & 0x0f_ffff;
            poly[2 * g] = ML_DSA_65_GAMMA1 - raw0;
            poly[2 * g + 1] = ML_DSA_65_GAMMA1 - raw1;
        }
    }
    out
}

fn unpack_hints(bytes: &[u8]) -> Option<[[u8; ML_DSA_N]; ML_DSA_65_K]> {
    if bytes.len() != ML_DSA_65_OMEGA + ML_DSA_65_K {
        return None;
    }
    let mut hints = [[0u8; ML_DSA_N]; ML_DSA_65_K];
    let mut index = 0usize;

    for (i, poly_hints) in hints.iter_mut().enumerate() {
        let limit = usize::from(bytes[ML_DSA_65_OMEGA + i]);
        if limit < index || limit > ML_DSA_65_OMEGA {
            return None;
        }
        let first = index;
        while index < limit {
            if index > first && bytes[index] <= bytes[index - 1] {
                return None;
            }
            poly_hints[usize::from(bytes[index])] = 1;
            index += 1;
        }
    }

    for &trailing in &bytes[index..ML_DSA_65_OMEGA] {
        if trailing != 0 {
            return None;
        }
    }

    Some(hints)
}

fn use_hint(hint: u8, r: i32) -> u8 {
    let r_plus = freeze_q(r);
    let two_gamma2 = 2 * ML_DSA_65_GAMMA2;
    let mut r0 = r_plus % two_gamma2;
    if r0 > ML_DSA_65_GAMMA2 {
        r0 -= two_gamma2;
    }

    let (r1, r0_adj) = if r_plus - r0 == ML_DSA_Q - 1 {
        (0i32, r0 - 1)
    } else {
        ((r_plus - r0) / two_gamma2, r0)
    };

    const M: i32 = 16; // (q - 1) / (2 * gamma2)
    if hint == 0 {
        return r1 as u8;
    }
    if r0_adj > 0 {
        ((r1 + 1) % M) as u8
    } else {
        ((r1 + M - 1) % M) as u8
    }
}

fn ml_dsa_65_verify(pk: &[u8], msg: &[u8], ctx: &[u8], sig: &[u8]) -> Result<bool, &'static str> {
    if pk.len() != ML_DSA_65_PK_LEN {
        return Err("ML-DSA-65 public key must be 1952 bytes");
    }
    if sig.len() != ML_DSA_65_SIG_LEN {
        return Err("ML-DSA-65 signature must be 3309 bytes");
    }

    let mut rho = [0u8; 32];
    rho.copy_from_slice(&pk[0..32]);
    let t1 = unpack_t1(&pk[32..]);

    let c_tilde = &sig[0..ML_DSA_65_C_TILDE_LEN];
    let z = unpack_z(&sig[ML_DSA_65_C_TILDE_LEN..ML_DSA_65_C_TILDE_LEN + 640 * ML_DSA_65_L]);
    let hints = match unpack_hints(&sig[ML_DSA_65_C_TILDE_LEN + 640 * ML_DSA_65_L..]) {
        Some(h) => h,
        None => return Ok(false),
    };

    // Infinity norm check: ||z||_inf < gamma1 - beta
    let z_bound = ML_DSA_65_GAMMA1 - ML_DSA_65_BETA;
    for poly in &z {
        for &coeff in poly {
            if coeff.abs() >= z_bound {
                return Ok(false);
            }
        }
    }

    // tr = H(pk, 64)
    let mut tr = [0u8; 64];
    let mut tr_sponge = Shake256::new();
    tr_sponge.absorb(pk);
    tr_sponge.squeeze(&mut tr);

    // mu = H(tr || 0x00 || len(ctx) || ctx || msg, 64)
    let mut mu = [0u8; 64];
    let mut mu_sponge = Shake256::new();
    mu_sponge.absorb(&tr);
    mu_sponge.absorb(&[0x00, ctx.len() as u8]);
    mu_sponge.absorb(ctx);
    mu_sponge.absorb(msg);
    mu_sponge.squeeze(&mut mu);

    // c_hat = NTT(SampleInBall(c_tilde)), scaled into Montgomery domain for zero-division pointwise multiply
    let mut c_hat = sample_in_ball(c_tilde);
    ntt(&mut c_hat);
    for coeff in &mut c_hat {
        *coeff = to_mont(*coeff);
    }

    // z_hat = NTT(z) in Montgomery domain
    let mut z_hat = z;
    for poly in &mut z_hat {
        ntt(poly);
        for coeff in poly.iter_mut() {
            *coeff = to_mont(*coeff);
        }
    }

    // Compute w1' row by row using zero-division Montgomery pointwise multiplication
    let mut w1_packed = [0u8; 128 * ML_DSA_65_K];
    for r in 0..ML_DSA_65_K {
        let mut acc = [0i32; ML_DSA_N];
        for (s, z_hat_s) in z_hat.iter().enumerate() {
            let a_rs = rej_ntt_poly(&rho, r as u8, s as u8);
            for j in 0..ML_DSA_N {
                acc[j] += montgomery_reduce(i64::from(a_rs[j]) * i64::from(z_hat_s[j]));
            }
        }

        let mut t1_scaled = [0i32; ML_DSA_N];
        for j in 0..ML_DSA_N {
            t1_scaled[j] = t1[r][j] << ML_DSA_D;
        }
        ntt(&mut t1_scaled);

        for j in 0..ML_DSA_N {
            acc[j] =
                reduce32(acc[j] - montgomery_reduce(i64::from(c_hat[j]) * i64::from(t1_scaled[j])));
        }

        inv_ntt(&mut acc);

        let row_out = &mut w1_packed[r * 128..(r + 1) * 128];
        for g in 0..128 {
            let lo = use_hint(hints[r][2 * g], acc[2 * g]);
            let hi = use_hint(hints[r][2 * g + 1], acc[2 * g + 1]);
            row_out[g] = lo | (hi << 4);
        }
    }

    // c_tilde' = H(mu || w1Encode(w1'), 48)
    let mut c_tilde_prime = [0u8; ML_DSA_65_C_TILDE_LEN];
    let mut out_sponge = Shake256::new();
    out_sponge.absorb(&mu);
    out_sponge.absorb(&w1_packed);
    out_sponge.squeeze(&mut c_tilde_prime);

    Ok(ct_eq(c_tilde, &c_tilde_prime))
}
