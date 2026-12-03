//! Secret encryption and decryption: local AES-256-GCM and the envelope format
//! of a key service.
//!
//! New values are written in **v2** (`v2.<key id>.<body>`, see [`v2`]),
//! bound to their owner, unless the write format setting says `v1`
//! ([`WriteFormat`]). Every format below is read always.
//!
//! Two older wire formats coexist (all parts base64-encoded, `:`-separated, and
//! base64 never contains `:` — so the part count identifies the format):
//!
//! * **3 parts** `{iv}:{authTag}:{ciphertext}` — local AES-256-GCM with the
//!   `SECRET_ENCRYPTION_KEY` env key (32 bytes, base64). Matches the Node.js
//!   `CryptoService` (`lib/crypto.ts`).
//! * **4 parts** `{encryptedDataKey}:{iv}:{authTag}:{ciphertext}`: an
//!   envelope backend (`EnvelopeCrypto`), which the binary passes in through
//!   `onecli_gateway::Hooks`. This workspace's binary passes none. This crate
//!   owns the format dispatch; the composition root selects the backend.
//!
//! The composition root (`wiring::create_crypto_service`) configures exactly
//! ONE backend — local AES when
//! `SECRET_ENCRYPTION_KEY` is set, else the binary's envelope backend (a
//! binary without one refuses to start keyless); construction is either/or,
//! never both.
//! **Decrypt** dispatches on the ciphertext's part count only to IDENTIFY the
//! format: a row written by the other backend fails with a clear cross-format
//! error — "secret uses the local AES format (iv:authTag:ciphertext) but
//! `SECRET_ENCRYPTION_KEY` is not configured on this deployment", or "secret
//! uses the envelope format (encryptedDataKey:iv:authTag:ciphertext) but
//! this deployment is configured for local AES (SECRET_ENCRYPTION_KEY) without
//! a key service", never a cross-backend decryption. Migrating a deployment from one
//! backend to the other therefore requires re-encrypting every stored row.
//!
//! Uses `ring::aead` (already a transitive dependency via rustls).

use anyhow::{bail, Context, Result};
use async_trait::async_trait;
use base64::Engine;
use ring::aead;
use ring::rand::{SecureRandom, SystemRandom};
pub use secret::Secret;
use zeroize::Zeroizing;

mod old_keys;
#[cfg(test)]
mod old_keys_tests;
pub mod owners;
pub mod v2;
#[cfg(test)]
mod v2_tests;
mod write_format;

pub use old_keys::{BadOldKeys, OLD_KEYS_SETTING};
pub use v2::{CiphertextOwner, V2Error};
pub use write_format::{BadWriteFormat, WriteFormat, WRITE_FORMAT_SETTING};

/// The 4-part envelope backend seam. A binary that carries an envelope
/// backend implements this and passes it in through `onecli_gateway::Hooks`;
/// the composition root (`wiring`) installs it when the deployment is
/// keyless. This crate never names an implementation.
#[async_trait]
pub trait EnvelopeCrypto: Send + Sync {
    /// Decrypt the 4-part `{encryptedDataKey}:{iv}:{authTag}:{ciphertext}`.
    async fn decrypt(&self, parts: &[&str]) -> Result<Secret>;
    /// Encrypt to the 4-part envelope format.
    async fn encrypt(&self, plaintext: &str) -> Result<String>;
    /// Seal a whole v2 envelope value (`v2.<k id>.<body>`) for its owner.
    /// Required, with no default: a backend that could not write v2 would
    /// otherwise fail on the first write, not at build time.
    async fn seal_v2(&self, plaintext: &str, owner: &CiphertextOwner<'_>) -> Result<String>;
    /// Open a v2 envelope value (`k` key id) for its owner. A backend that
    /// does not read v2 refuses it, naming the key id only.
    async fn open_v2(
        &self,
        key_id: &str,
        _body: &[u8],
        _owner: &CiphertextOwner<'_>,
    ) -> Result<Secret> {
        Err(V2Error::UnknownKeyId(key_id.to_owned()).into())
    }
}

const KEY_LEN: usize = 32;
const IV_LEN: usize = 12;
const TAG_LEN: usize = 16;

/// Service for encrypting/decrypting secrets with whichever backend the
/// deployment configures (see the module docs).
pub struct CryptoService {
    /// Local AES-256-GCM key from `SECRET_ENCRYPTION_KEY`, when configured.
    aes: Option<aead::LessSafeKey>,
    /// The v2 id of the local key (`l` and 8 hex chars), when configured.
    aes_key_id: Option<String>,
    /// Old local keys (`SECRET_ENCRYPTION_KEYS_OLD`) by their v2 id. They
    /// only open a v2 value whose id names one, and never seal.
    old_aes: Vec<(String, aead::LessSafeKey)>,
    /// Envelope (KMS) backend, when the AES key is not configured.
    kms: Option<Box<dyn EnvelopeCrypto>>,
    /// The format new values are written in. Never consulted on a read.
    write_format: WriteFormat,
}

impl CryptoService {
    /// Create a CryptoService with the given envelope backend (KMS). Used by
    /// the composition root when `SECRET_ENCRYPTION_KEY` is not configured.
    /// Writes the default format until [`Self::with_write_format`] says
    /// otherwise.
    pub fn from_envelope_backend(kms: Box<dyn EnvelopeCrypto>) -> Self {
        Self {
            aes: None,
            aes_key_id: None,
            old_aes: Vec::new(),
            kms: Some(kms),
            write_format: WriteFormat::default(),
        }
    }

    /// The same service, writing new values in `write_format`. The
    /// composition root passes the parsed setting. Reads are not affected.
    #[must_use]
    pub fn with_write_format(mut self, write_format: WriteFormat) -> Self {
        self.write_format = write_format;
        self
    }

    /// The format this service writes new values in.
    #[must_use]
    pub fn write_format(&self) -> WriteFormat {
        self.write_format
    }

    /// Create an AES-only CryptoService from a base64-encoded 32-byte key.
    pub fn from_base64_key(key_b64: &str) -> Result<Self> {
        Self::from_base64_keys(key_b64, None)
    }

    /// Create an AES-only CryptoService from the current key and the old
    /// keys setting (`SECRET_ENCRYPTION_KEYS_OLD`, comma separated). Old
    /// keys open only v2 values that name them. A bad old keys setting is
    /// refused with [`BadOldKeys`], which names places, never values.
    pub fn from_base64_keys(key_b64: &str, old_keys: Option<&str>) -> Result<Self> {
        let mut service = Self::from_current_key(key_b64)?;
        let current = base64::engine::general_purpose::STANDARD
            .decode(key_b64)
            .map(Zeroizing::new)
            .context("SECRET_ENCRYPTION_KEY is not valid base64")?;
        for old in old_keys::parse_old_keys(old_keys, Some(&current))? {
            service.old_aes.push((old.id, aes_key(&old.bytes)?));
        }
        Ok(service)
    }

    /// The id new local values are sealed under, or `None` with no local
    /// key. Never fails.
    #[must_use]
    pub fn current_local_key_id(&self) -> Option<&str> {
        self.aes_key_id.as_deref()
    }

    fn from_current_key(key_b64: &str) -> Result<Self> {
        let key_bytes = base64::engine::general_purpose::STANDARD
            .decode(key_b64)
            .context("SECRET_ENCRYPTION_KEY is not valid base64")?;

        if key_bytes.len() != KEY_LEN {
            bail!(
                "SECRET_ENCRYPTION_KEY must be exactly {KEY_LEN} bytes (got {})",
                key_bytes.len()
            );
        }

        let key = aes_key(&key_bytes)?;

        Ok(Self {
            aes: Some(key),
            aes_key_id: Some(v2::local_key_id(&key_bytes)),
            old_aes: Vec::new(),
            kms: None,
            write_format: WriteFormat::default(),
        })
    }

    /// Open a stored value for its owner (see [`Self::open_stored`]). Every
    /// caller names the owner (`owners`), so a v2 value opens only for the
    /// row it was sealed for. An old value opens for any well formed owner.
    pub async fn decrypt(&self, stored: &str, owner: &CiphertextOwner<'_>) -> Result<Secret> {
        self.open_stored(stored, owner).await
    }

    /// Decrypt an old value, dispatching on its part count (3 = local AES,
    /// 4 = envelope) to identify the format. Only the configured
    /// backend's format decrypts; the other fails with the clear
    /// cross-format error described in the module docs.
    async fn open_legacy(&self, encrypted: &str) -> Result<Secret> {
        if v2::is_versioned(encrypted) {
            bail!("a versioned ciphertext needs its owner to open");
        }
        let parts: Vec<&str> = encrypted.split(':').collect();
        match parts.len() {
            3 => self.decrypt_aes(&parts),
            4 => match self.kms.as_ref() {
                Some(kms) => kms.decrypt(&parts).await,
                None => bail!(
                    "secret uses the envelope format \
                     (encryptedDataKey:iv:authTag:ciphertext) but this deployment is \
                     configured for local AES (SECRET_ENCRYPTION_KEY) without a key service"
                ),
            },
            _ => bail!(
                "invalid encrypted format: expected iv:authTag:ciphertext or \
                 encryptedDataKey:iv:authTag:ciphertext"
            ),
        }
    }

    /// Open a stored value for its owner. A v2 value opens with the key its
    /// id names (the local key for `l`, the envelope backend for `k`) and
    /// only for the owner it was sealed for. An old value opens as it
    /// always has, with no owner check (it was sealed with none), but a
    /// malformed owner is refused either way. Both formats open whatever
    /// the write format setting says.
    pub async fn open_stored(&self, stored: &str, owner: &CiphertextOwner<'_>) -> Result<Secret> {
        if !v2::is_versioned(stored) {
            owner.check()?;
            return self.open_legacy(stored).await;
        }
        let value = v2::parse_v2(stored)?;
        if value.key_id.starts_with('l') {
            return match (self.aes.as_ref(), self.aes_key_id.as_deref()) {
                // Two checks: the label must be this key's id, and the
                // seal covers the label, so a changed one fails there too.
                (Some(key), Some(id)) if id == value.key_id => {
                    Ok(v2::open_sealed(key, value.key_id, &value.body, owner)?)
                }
                // An old key opens only the value whose id names it: the
                // lookup is by id, never a try of each key.
                _ => match self.old_aes.iter().find(|(id, _)| id == value.key_id) {
                    Some((_, key)) => Ok(v2::open_sealed(key, value.key_id, &value.body, owner)?),
                    None => Err(V2Error::UnknownKeyId(value.key_id.to_owned()).into()),
                },
            };
        }
        match self.kms.as_ref() {
            Some(kms) => kms.open_v2(value.key_id, &value.body, owner).await,
            None => Err(V2Error::UnknownKeyId(value.key_id.to_owned()).into()),
        }
    }

    /// Decrypt the 3-part local AES format.
    ///
    /// Note: `ring` expects ciphertext || tag concatenated (not separate).
    /// Node.js outputs them separately, so we concatenate before decrypting.
    fn decrypt_aes(&self, parts: &[&str]) -> Result<Secret> {
        let Some(key) = self.aes.as_ref() else {
            bail!(
                "secret uses the local AES format (iv:authTag:ciphertext) but \
                 SECRET_ENCRYPTION_KEY is not configured on this deployment"
            );
        };

        let b64 = &base64::engine::general_purpose::STANDARD;

        let iv = b64.decode(parts[0]).context("invalid IV base64")?;
        let auth_tag = b64.decode(parts[1]).context("invalid auth tag base64")?;
        let ciphertext = b64.decode(parts[2]).context("invalid ciphertext base64")?;

        check_iv_and_tag(&iv, &auth_tag)?;
        open_with_key(key, &iv, &auth_tag, &ciphertext)
    }

    /// Encrypt a plaintext string with the configured backend (local AES when
    /// `SECRET_ENCRYPTION_KEY` is set, else the envelope backend), in the
    /// format this service writes ([`WriteFormat`]):
    ///
    /// * v2 (the default): `v2.<key id>.<body>`, sealed with the id of its
    ///   key and its owner as additional data, so it opens for no other
    ///   owner and under no other label.
    /// * v1: the 3-part (local) or 4-part (envelope) format from before v2,
    ///   which opens for any owner.
    ///
    /// Output matches the TypeScript service and this struct's `decrypt`. A
    /// malformed owner is refused in either format.
    pub async fn encrypt(&self, plaintext: &str, owner: &CiphertextOwner<'_>) -> Result<String> {
        owner.check()?;
        if let Some(key) = self.aes.as_ref() {
            return match (self.write_format, self.aes_key_id.as_deref()) {
                (WriteFormat::V1, _) => encrypt_aes(key, plaintext),
                (WriteFormat::V2, Some(key_id)) => {
                    Ok(v2::seal_local(key, key_id, plaintext, owner)?)
                }
                // Unreachable by construction (`from_base64_key` sets both),
                // but fail clearly rather than write another format.
                (WriteFormat::V2, None) => bail!("the local key has no key id"),
            };
        }

        let Some(kms) = self.kms.as_ref() else {
            // Unreachable by construction (from_env/from_base64_key always set
            // one backend), but fail clearly rather than panic.
            bail!("no encryption backend configured");
        };

        match self.write_format {
            WriteFormat::V2 => kms.seal_v2(plaintext, owner).await,
            WriteFormat::V1 => kms.encrypt(plaintext).await,
        }
    }
}

// ── AES helpers (shared by both backends) ───────────────────────────────

/// An AES-256-GCM key from 32 bytes.
fn aes_key(bytes: &[u8]) -> Result<aead::LessSafeKey> {
    let unbound = aead::UnboundKey::new(&aead::AES_256_GCM, bytes)
        .map_err(|_| anyhow::anyhow!("failed to create AES-256-GCM key"))?;
    Ok(aead::LessSafeKey::new(unbound))
}

/// Validate IV and auth tag lengths before touching the cipher.
/// Public: an envelope backend validates the same envelope parts.
pub fn check_iv_and_tag(iv: &[u8], auth_tag: &[u8]) -> Result<()> {
    if iv.len() != IV_LEN {
        bail!("invalid IV length: expected {IV_LEN}, got {}", iv.len());
    }
    if auth_tag.len() != TAG_LEN {
        bail!(
            "invalid auth tag length: expected {TAG_LEN}, got {}",
            auth_tag.len()
        );
    }
    Ok(())
}

/// AES-256-GCM open with an already-built key.
/// `ring` expects ciphertext || tag concatenated, so we join them here.
fn open_with_key(
    key: &aead::LessSafeKey,
    iv: &[u8],
    auth_tag: &[u8],
    ciphertext: &[u8],
) -> Result<Secret> {
    let nonce =
        aead::Nonce::try_assume_unique_for_key(iv).map_err(|_| anyhow::anyhow!("invalid nonce"))?;

    // Wiped on drop: after `open_in_place` this buffer holds the plain value.
    let mut in_out = Zeroizing::new(Vec::with_capacity(ciphertext.len() + auth_tag.len()));
    in_out.extend_from_slice(ciphertext);
    in_out.extend_from_slice(auth_tag);

    let plaintext = key
        .open_in_place(nonce, aead::Aad::empty(), &mut in_out)
        .map_err(|_| anyhow::anyhow!("decryption failed: invalid key or corrupted data"))?;

    let text = std::str::from_utf8(plaintext).context("decrypted value is not valid UTF-8")?;
    Ok(Secret::new(text))
}

/// AES-256-GCM decrypt with raw key bytes (the KMS data key).
/// Public: an envelope backend opens envelopes with it.
pub fn aes_gcm_decrypt(
    key_bytes: &[u8],
    iv: &[u8],
    auth_tag: &[u8],
    ciphertext: &[u8],
) -> Result<Secret> {
    let unbound_key = aead::UnboundKey::new(&aead::AES_256_GCM, key_bytes)
        .map_err(|_| anyhow::anyhow!("failed to create AES-256-GCM key from data key"))?;
    let key = aead::LessSafeKey::new(unbound_key);
    open_with_key(&key, iv, auth_tag, ciphertext)
}

/// AES-256-GCM seal: returns `(iv, auth_tag, ciphertext)` raw parts.
/// Public: an envelope backend seals envelopes with it.
pub fn seal_with_key(key: &aead::LessSafeKey, plaintext: &str) -> Result<([u8; IV_LEN], Vec<u8>)> {
    let rng = SystemRandom::new();
    let mut iv = [0u8; IV_LEN];
    rng.fill(&mut iv)
        .map_err(|_| anyhow::anyhow!("failed to generate random IV"))?;

    let nonce = aead::Nonce::try_assume_unique_for_key(&iv)
        .map_err(|_| anyhow::anyhow!("invalid nonce"))?;

    let mut in_out = plaintext.as_bytes().to_vec();
    key.seal_in_place_append_tag(nonce, aead::Aad::empty(), &mut in_out)
        .map_err(|_| anyhow::anyhow!("encryption failed"))?;

    // ring appends the 16-byte auth tag after the ciphertext.
    Ok((iv, in_out))
}

/// Encrypt to the 3-part local AES format `{iv}:{authTag}:{ciphertext}`.
fn encrypt_aes(key: &aead::LessSafeKey, plaintext: &str) -> Result<String> {
    let (iv, in_out) = seal_with_key(key, plaintext)?;
    let ciphertext = &in_out[..plaintext.len()];
    let auth_tag = &in_out[plaintext.len()..];

    let b64 = &base64::engine::general_purpose::STANDARD;
    Ok(format!(
        "{}:{}:{}",
        b64.encode(iv),
        b64.encode(auth_tag),
        b64.encode(ciphertext),
    ))
}

// ── Tests ───────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::owners::TEST_OWNER;
    use super::*;
    use ring::rand::{SecureRandom, SystemRandom};

    /// Generate a random 32-byte key and return it as base64.
    fn random_key_b64() -> String {
        let rng = SystemRandom::new();
        let mut key = [0u8; KEY_LEN];
        rng.fill(&mut key).expect("generate random key");
        base64::engine::general_purpose::STANDARD.encode(key)
    }

    /// Encrypt a plaintext using the same format as Node.js `lib/crypto.ts`.
    /// Returns `{iv_b64}:{authTag_b64}:{ciphertext_b64}`.
    fn encrypt_like_nodejs(key_b64: &str, plaintext: &str) -> String {
        let key_bytes = base64::engine::general_purpose::STANDARD
            .decode(key_b64)
            .expect("decode key");

        let rng = SystemRandom::new();
        let mut iv = [0u8; IV_LEN];
        rng.fill(&mut iv).expect("generate IV");

        let unbound = aead::UnboundKey::new(&aead::AES_256_GCM, &key_bytes).expect("create key");
        let key = aead::LessSafeKey::new(unbound);

        let nonce = aead::Nonce::try_assume_unique_for_key(&iv).expect("create nonce");

        let mut in_out = plaintext.as_bytes().to_vec();
        // ring appends the tag to in_out
        key.seal_in_place_append_tag(nonce, aead::Aad::empty(), &mut in_out)
            .expect("encrypt");

        // Split: ciphertext is first (plaintext.len() bytes), tag is last TAG_LEN bytes
        let ciphertext = &in_out[..plaintext.len()];
        let auth_tag = &in_out[plaintext.len()..];

        let b64 = &base64::engine::general_purpose::STANDARD;
        format!(
            "{}:{}:{}",
            b64.encode(iv),
            b64.encode(auth_tag),
            b64.encode(ciphertext),
        )
    }

    #[tokio::test]
    async fn encrypt_decrypt_round_trip() {
        let key_b64 = random_key_b64();
        let plaintext =
            r#"{"access_token":"ya29.new","refresh_token":"1//0e","expires_at":1700000000}"#;

        // Under each write format: the shape that format has, and a round
        // trip through `decrypt`.
        for format in [WriteFormat::V2, WriteFormat::V1] {
            let service = CryptoService::from_base64_key(&key_b64)
                .expect("create service")
                .with_write_format(format);
            let encrypted = service
                .encrypt(plaintext, &TEST_OWNER)
                .await
                .expect("encrypt");

            match format {
                WriteFormat::V2 => assert!(v2::is_versioned(&encrypted)),
                // 3 base64 parts separated by colons
                WriteFormat::V1 => assert_eq!(encrypted.split(':').count(), 3),
            }
            assert!(!encrypted.contains("ya29.new"), "{format:?}");

            let decrypted = service
                .decrypt(&encrypted, &TEST_OWNER)
                .await
                .expect("decrypt");
            assert_eq!(decrypted, plaintext, "{format:?}");
        }
    }

    #[tokio::test]
    async fn decrypt_round_trip() {
        let key_b64 = random_key_b64();
        let plaintext = "sk-ant-api03-test-key-1234567890";

        let encrypted = encrypt_like_nodejs(&key_b64, plaintext);
        let service = CryptoService::from_base64_key(&key_b64).expect("create service");
        let decrypted = service
            .decrypt(&encrypted, &TEST_OWNER)
            .await
            .expect("decrypt");

        assert_eq!(decrypted, plaintext);
    }

    #[tokio::test]
    async fn decrypt_empty_plaintext() {
        let key_b64 = random_key_b64();
        let encrypted = encrypt_like_nodejs(&key_b64, "");
        let service = CryptoService::from_base64_key(&key_b64).expect("create service");
        let decrypted = service
            .decrypt(&encrypted, &TEST_OWNER)
            .await
            .expect("decrypt");
        assert_eq!(decrypted, "");
    }

    #[tokio::test]
    async fn decrypt_unicode() {
        let key_b64 = random_key_b64();
        let plaintext = "héllo wörld 🔑";
        let encrypted = encrypt_like_nodejs(&key_b64, plaintext);
        let service = CryptoService::from_base64_key(&key_b64).expect("create service");
        let decrypted = service
            .decrypt(&encrypted, &TEST_OWNER)
            .await
            .expect("decrypt");
        assert_eq!(decrypted, plaintext);
    }

    #[tokio::test]
    async fn decrypt_wrong_key_fails() {
        let key1 = random_key_b64();
        let key2 = random_key_b64();

        let encrypted = encrypt_like_nodejs(&key1, "secret");
        let service = CryptoService::from_base64_key(&key2).expect("create service");
        assert!(service.decrypt(&encrypted, &TEST_OWNER).await.is_err());
    }

    #[tokio::test]
    async fn decrypt_corrupted_ciphertext_fails() {
        let key_b64 = random_key_b64();
        let encrypted = encrypt_like_nodejs(&key_b64, "secret");

        // Corrupt the ciphertext portion
        let parts: Vec<&str> = encrypted.splitn(3, ':').collect();
        let mut ciphertext = base64::engine::general_purpose::STANDARD
            .decode(parts[2])
            .expect("decode");
        if let Some(b) = ciphertext.first_mut() {
            *b ^= 0xff;
        }
        let corrupted = base64::engine::general_purpose::STANDARD.encode(&ciphertext);
        let corrupted_encrypted = format!("{}:{}:{}", parts[0], parts[1], corrupted);

        let service = CryptoService::from_base64_key(&key_b64).expect("create service");
        assert!(service
            .decrypt(&corrupted_encrypted, &TEST_OWNER)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn invalid_format_missing_parts() {
        let key_b64 = random_key_b64();
        let service = CryptoService::from_base64_key(&key_b64).expect("create service");
        assert!(service.decrypt("only_one_part", &TEST_OWNER).await.is_err());
        assert!(service.decrypt("two:parts", &TEST_OWNER).await.is_err());
        assert!(service.decrypt("a:b:c:d:e", &TEST_OWNER).await.is_err());
    }

    #[tokio::test]
    async fn envelope_format_without_a_key_service_errors_clearly() {
        // An AES-configured service asked to decrypt a 4-part (envelope)
        // row must say what is missing, not report a generic parse failure.
        let key_b64 = random_key_b64();
        let service = CryptoService::from_base64_key(&key_b64).expect("create service");
        let err = service
            .decrypt("ZWRr:aXY=:dGFn:Y3Q=", &TEST_OWNER)
            .await
            .expect_err("4-part input must fail without a key service");
        assert!(
            err.to_string().contains("without a key service"),
            "got: {err}"
        );
    }

    #[test]
    fn invalid_key_length() {
        let short_key = base64::engine::general_purpose::STANDARD.encode([0u8; 16]);
        assert!(CryptoService::from_base64_key(&short_key).is_err());
    }

    #[test]
    fn invalid_base64_key() {
        assert!(CryptoService::from_base64_key("not-valid-base64!!!").is_err());
    }
}
