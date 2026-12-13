//! Ciphertext format v2: `v2.<key id>.<base64url body>`.
//!
//! * The key id names the key that sealed the value: `l` and the first 8
//!   hex chars of SHA-256 of a local key's bytes, or `k` and a short id
//!   from the envelope backend's key map.
//! * Local body: `iv (12) || ciphertext || tag (16)`.
//! * Envelope body: `len (2, big endian) || encrypted data key || iv (12) ||
//!   ciphertext || tag (16)`.
//! * AES-256-GCM, with additional data that binds the value to the id of
//!   its key and to its owner:
//!   `onecli:v2|key=<key id>|org=<org id>|table=<table>|row=<row id>|col=<column>`.
//!   The key id there is the label in the value's prefix, exactly as
//!   written, so a label cannot be changed without the open failing.
//!   [`CiphertextOwner::aad`] is the one place that builds the string.
//!
//! Old values never start with `v<digit>.` (base64 has no dot), so the
//! prefix alone tells the formats apart. New values are written in v2 unless
//! the write format setting says otherwise ([`crate::WriteFormat`]). The
//! TypeScript twin is `packages/api/src/lib/ciphertext-v2.ts`
//! and `packages/api/src/lib/ciphertext-v2.fixture.json` pins both.

use std::fmt;

use base64::Engine;
use ring::rand::{SecureRandom, SystemRandom};
use ring::{aead, digest};
use secret::Secret;
use zeroize::Zeroizing;

const IV_LEN: usize = 12;
const TAG_LEN: usize = 16;
const MAX_KEY_ID_LEN: usize = 17;

/// Who a ciphertext belongs to. Table and column are constants in code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CiphertextOwner<'a> {
    pub org_id: &'a str,
    pub table: &'a str,
    pub row_id: &'a str,
    pub column: &'a str,
}

impl CiphertextOwner<'_> {
    /// Refuse a malformed owner: each field must be non-empty and free of
    /// the `|` separator.
    pub fn check(&self) -> Result<(), V2Error> {
        let fields = [self.org_id, self.table, self.row_id, self.column];
        if fields.iter().any(|f| f.is_empty() || f.contains('|')) {
            return Err(V2Error::BadOwner);
        }
        Ok(())
    }

    /// The additional data a v2 value is sealed with: the id of its key
    /// (the label in the value's prefix, as written) and its owner. The
    /// one place that builds the string.
    ///
    /// Two different inputs never give the same string. No field holds
    /// `|` (a key id is `l` or `k` and lowercase letters or digits, and
    /// [`Self::check`] refuses it in the rest), so the string always splits
    /// on `|` into the same six parts: the format name, then five fields,
    /// each a fixed name and its value. A `=` inside a value changes
    /// nothing: the name ends at the first `=` of its part.
    pub fn aad(&self, key_id: &str) -> Result<String, V2Error> {
        if !valid_key_id(key_id) {
            return Err(V2Error::Malformed("bad key id"));
        }
        self.check()?;
        Ok(format!(
            "onecli:v2|key={key_id}|org={}|table={}|row={}|col={}",
            self.org_id, self.table, self.row_id, self.column
        ))
    }
}

/// Why a v2 value did not open. No variant carries the value, the key or
/// the plaintext: only the version or the key id, which are safe to log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum V2Error {
    /// The value is not versioned at all.
    NotVersioned,
    /// A version this build cannot read.
    UnsupportedVersion(String),
    /// The shape is wrong: missing parts, a bad key id, bad base64.
    Malformed(&'static str),
    /// A key id this server holds no key for.
    UnknownKeyId(String),
    /// The GCM check failed: wrong key, wrong owner, or changed bytes.
    OpenFailed,
    /// The plaintext is not UTF-8.
    NotUtf8,
    /// An owner field is empty or holds the `|` separator.
    BadOwner,
    /// The value could not be sealed (no random IV, or the cipher refused).
    SealFailed,
}

impl fmt::Display for V2Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotVersioned => write!(f, "not a versioned ciphertext"),
            Self::UnsupportedVersion(v) => write!(f, "unsupported ciphertext version {v}"),
            Self::Malformed(why) => write!(f, "invalid v2 ciphertext: {why}"),
            Self::UnknownKeyId(id) => write!(f, "unknown ciphertext key id {id}"),
            Self::OpenFailed => write!(f, "decryption failed: invalid key or corrupted data"),
            Self::NotUtf8 => write!(f, "decrypted value is not valid UTF-8"),
            Self::BadOwner => write!(f, "invalid ciphertext owner"),
            Self::SealFailed => write!(f, "encryption failed"),
        }
    }
}

impl std::error::Error for V2Error {}

/// A parsed v2 value: its key id and its raw body.
#[derive(Clone, PartialEq, Eq)]
pub struct V2Value<'a> {
    pub key_id: &'a str,
    pub body: Vec<u8>,
}

// The body is ciphertext: keep it out of debug output anyway.
impl fmt::Debug for V2Value<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("V2Value")
            .field("key_id", &self.key_id)
            .field("body_len", &self.body.len())
            .finish()
    }
}

/// The version prefix (`v` and 1 to 4 digits, then a dot), if any.
fn version_of(stored: &str) -> Option<&str> {
    let dot = stored.find('.')?;
    let version = &stored[..dot];
    let digits = version.strip_prefix('v')?;
    let ok = (1..=4).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit());
    ok.then_some(version)
}

/// Whether a stored value carries a version prefix (`v<digits>.`).
pub fn is_versioned(stored: &str) -> bool {
    version_of(stored).is_some()
}

fn valid_key_id(id: &str) -> bool {
    let mut bytes = id.bytes();
    let first_ok = matches!(bytes.next(), Some(b'l' | b'k'));
    first_ok
        && (2..=MAX_KEY_ID_LEN).contains(&id.len())
        && bytes.all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
}

/// Parse a stored v2 value.
pub fn parse_v2(stored: &str) -> Result<V2Value<'_>, V2Error> {
    match version_of(stored) {
        None => return Err(V2Error::NotVersioned),
        Some("v2") => {}
        Some(other) => return Err(V2Error::UnsupportedVersion(other.to_owned())),
    }
    let mut parts = stored.split('.');
    let (Some(_), Some(key_id), Some(body), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(V2Error::Malformed("expected v2.<key id>.<body>"));
    };
    if !valid_key_id(key_id) {
        return Err(V2Error::Malformed("bad key id"));
    }
    if body.is_empty() {
        return Err(V2Error::Malformed("empty body"));
    }
    let body = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(body)
        .map_err(|_| V2Error::Malformed("bad body encoding"))?;
    Ok(V2Value { key_id, body })
}

/// The id of a local key: `l` and the first 8 hex chars of SHA-256 of it.
pub fn local_key_id(key: &[u8]) -> String {
    let hash = digest::digest(&digest::SHA256, key);
    let mut id = String::with_capacity(9);
    id.push('l');
    for byte in &hash.as_ref()[..4] {
        id.push_str(&format!("{byte:02x}"));
    }
    id
}

/// Open `iv || ciphertext || tag` with a 32-byte key and the additional
/// data of the value's key id and owner. `key_id` is the label from the
/// value's prefix. Any other owner, or any other label, fails with
/// [`V2Error::OpenFailed`].
pub fn open_sealed(
    key: &aead::LessSafeKey,
    key_id: &str,
    sealed: &[u8],
    owner: &CiphertextOwner<'_>,
) -> Result<Secret, V2Error> {
    if sealed.len() < IV_LEN + TAG_LEN {
        return Err(V2Error::Malformed("body too short"));
    }
    let (iv, rest) = sealed.split_at(IV_LEN);
    let nonce =
        aead::Nonce::try_assume_unique_for_key(iv).map_err(|_| V2Error::Malformed("bad iv"))?;
    let aad = owner.aad(key_id)?;
    // Wiped on drop: after `open_in_place` this buffer holds the plain value.
    let mut in_out = Zeroizing::new(rest.to_vec());
    let plain = key
        .open_in_place(nonce, aead::Aad::from(aad.as_bytes()), &mut in_out)
        .map_err(|_| V2Error::OpenFailed)?;
    let text = std::str::from_utf8(plain).map_err(|_| V2Error::NotUtf8)?;
    Ok(Secret::new(text))
}

/// Open a sealed part with raw key bytes (an envelope's data key).
pub fn open_sealed_with_bytes(
    key_bytes: &[u8],
    key_id: &str,
    sealed: &[u8],
    owner: &CiphertextOwner<'_>,
) -> Result<Secret, V2Error> {
    let unbound = aead::UnboundKey::new(&aead::AES_256_GCM, key_bytes)
        .map_err(|_| V2Error::Malformed("bad data key length"))?;
    open_sealed(&aead::LessSafeKey::new(unbound), key_id, sealed, owner)
}

/// An envelope body split into its encrypted data key and its sealed part.
pub struct EnvelopeBody<'a> {
    pub encrypted_data_key: &'a [u8],
    pub sealed: &'a [u8],
}

/// Split an envelope body: `len (2) || encrypted data key || sealed`.
pub fn split_envelope_body(body: &[u8]) -> Result<EnvelopeBody<'_>, V2Error> {
    let Some((len, rest)) = body.split_first_chunk::<2>() else {
        return Err(V2Error::Malformed("envelope body too short"));
    };
    let key_len = usize::from(u16::from_be_bytes(*len));
    if key_len == 0 || rest.len() < key_len + IV_LEN + TAG_LEN {
        return Err(V2Error::Malformed("bad data key length"));
    }
    let (encrypted_data_key, sealed) = rest.split_at(key_len);
    Ok(EnvelopeBody {
        encrypted_data_key,
        sealed,
    })
}

/// Seal `iv || ciphertext || tag` under a key, its id, an IV and an owner.
/// The IV must be unique for the key: production passes a fresh random one
/// ([`seal_local`], [`seal_envelope`]), and only tests pass a fixed one.
fn seal_with_iv(
    key: &aead::LessSafeKey,
    key_id: &str,
    iv: [u8; IV_LEN],
    plaintext: &str,
    owner: &CiphertextOwner<'_>,
) -> Result<Vec<u8>, V2Error> {
    let aad = owner.aad(key_id)?;
    let nonce = aead::Nonce::assume_unique_for_key(iv);
    // Wiped on drop: until the seal runs this buffer holds the plain value,
    // and a failed seal leaves it there.
    let mut in_out = Zeroizing::new(plaintext.as_bytes().to_vec());
    key.seal_in_place_append_tag(nonce, aead::Aad::from(aad.as_bytes()), &mut *in_out)
        .map_err(|_| V2Error::SealFailed)?;
    let mut out = Vec::with_capacity(IV_LEN + in_out.len());
    out.extend_from_slice(&iv);
    out.extend_from_slice(&in_out);
    Ok(out)
}

/// `iv || ciphertext || tag` with a fresh random IV.
fn seal_fresh(
    key: &aead::LessSafeKey,
    key_id: &str,
    plaintext: &str,
    owner: &CiphertextOwner<'_>,
) -> Result<Vec<u8>, V2Error> {
    let mut iv = [0u8; IV_LEN];
    SystemRandom::new()
        .fill(&mut iv)
        .map_err(|_| V2Error::SealFailed)?;
    seal_with_iv(key, key_id, iv, plaintext, owner)
}

/// A whole v2 value from its key id and body.
fn format_v2(key_id: &str, body: &[u8]) -> Result<String, V2Error> {
    if !valid_key_id(key_id) {
        return Err(V2Error::Malformed("bad key id"));
    }
    Ok(format!(
        "v2.{key_id}.{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(body)
    ))
}

/// An envelope body: `len (2) || encrypted data key || sealed`.
fn join_envelope_body(encrypted_data_key: &[u8], sealed: &[u8]) -> Result<Vec<u8>, V2Error> {
    let len = u16::try_from(encrypted_data_key.len())
        .ok()
        .filter(|len| *len > 0)
        .ok_or(V2Error::Malformed("bad data key length"))?;
    let mut body = Vec::with_capacity(2 + encrypted_data_key.len() + sealed.len());
    body.extend_from_slice(&len.to_be_bytes());
    body.extend_from_slice(encrypted_data_key);
    body.extend_from_slice(sealed);
    Ok(body)
}

/// Seal a whole local v2 value, `v2.<key id>.<iv || ciphertext || tag>`,
/// with a fresh random IV.
///
/// One `key_id` goes both under the seal and into the label, so the two
/// can never differ: a writer cannot seal under one id and name another.
/// `key_id` must be the id of `key` ([`local_key_id`]).
pub fn seal_local(
    key: &aead::LessSafeKey,
    key_id: &str,
    plaintext: &str,
    owner: &CiphertextOwner<'_>,
) -> Result<String, V2Error> {
    format_v2(key_id, &seal_fresh(key, key_id, plaintext, owner)?)
}

/// Seal a whole envelope v2 value,
/// `v2.<key id>.<len || encrypted data key || iv || ciphertext || tag>`,
/// with a fresh random IV, under an envelope's data key.
///
/// One `key_id` goes both under the seal and into the label, as in
/// [`seal_local`]. `key_id` names the key that wrapped the data key.
pub fn seal_envelope(
    data_key: &[u8],
    key_id: &str,
    encrypted_data_key: &[u8],
    plaintext: &str,
    owner: &CiphertextOwner<'_>,
) -> Result<String, V2Error> {
    let unbound = aead::UnboundKey::new(&aead::AES_256_GCM, data_key)
        .map_err(|_| V2Error::Malformed("bad data key length"))?;
    let key = aead::LessSafeKey::new(unbound);
    let sealed = seal_fresh(&key, key_id, plaintext, owner)?;
    format_v2(key_id, &join_envelope_body(encrypted_data_key, &sealed)?)
}

#[cfg(test)]
pub(crate) mod test_seal {
    //! Test only: seal with a fixed IV, so the fixture strings are exact.
    use super::*;

    pub(crate) fn seal(
        key: &aead::LessSafeKey,
        key_id: &str,
        iv: [u8; IV_LEN],
        plaintext: &str,
        owner: &CiphertextOwner<'_>,
    ) -> Vec<u8> {
        seal_with_iv(key, key_id, iv, plaintext, owner).expect("seal")
    }

    pub(crate) fn seal_local(
        key_bytes: &[u8],
        iv: [u8; IV_LEN],
        plaintext: &str,
        owner: &CiphertextOwner<'_>,
    ) -> String {
        let key = aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, key_bytes).expect("key"),
        );
        let key_id = local_key_id(key_bytes);
        let body = seal(&key, &key_id, iv, plaintext, owner);
        format!(
            "v2.{key_id}.{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(body)
        )
    }
}
