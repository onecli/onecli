//! What a Bitwarden Secrets Manager access token opens, and how.
//!
//! Secrets Manager encrypts names and values in the client. An access token
//! is `0.<client id>.<client secret>:<seed>`: the first part signs in, and
//! the 16-byte seed, which never reaches Bitwarden, derives the key that
//! opens the organization key the sign-in answers with. The organization
//! key opens every name and value the machine account may read.
//!
//! Everything sealed travels as `2.<iv>|<ciphertext>|<mac>` in base64:
//! AES-256-CBC with PKCS#7 padding, authenticated by HMAC-SHA256 over the IV
//! and the ciphertext. That is the only kind read here. Any other kind, a
//! wrong length or a bad MAC is [`Unreadable`], so nothing unauthenticated
//! is ever decrypted and a newer kind fails closed.
//!
//! The primitives are aws-lc-rs, the library the gateway's TLS already runs
//! on. No key and nothing opened is ever logged or printed.

use aws_lc_rs::cipher::{DecryptionContext, PaddedBlockDecryptingKey, UnboundCipherKey, AES_256};
use aws_lc_rs::constant_time::verify_slices_are_equal;
use aws_lc_rs::{hkdf, hmac};
use base64::alphabet;
use base64::engine::general_purpose::GeneralPurpose;
use base64::engine::{DecodePaddingMode, GeneralPurposeConfig};
use base64::Engine;
use crypto::Secret;
use zeroize::Zeroizing;

/// The only token version there is.
const TOKEN_VERSION: &str = "0";
/// The longest token read. A real one is about 100 bytes.
const MAX_TOKEN_BYTES: usize = 512;
/// The seed's length.
const SEED_LEN: usize = 16;
/// A key's length: 32 bytes for AES-256, then 32 for HMAC-SHA256.
const KEY_LEN: usize = 64;
const ENC_KEY_LEN: usize = 32;
const IV_LEN: usize = 16;
const MAC_LEN: usize = 32;
/// The kind of a sealed string read here: AES-256-CBC with HMAC-SHA256.
const SEALED_KIND: &str = "2";

/// Standard base64, with or without its padding: Bitwarden writes it and
/// reads it either way.
const BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

/// A token, a key or a sealed string that cannot be read. It says nothing
/// about why: the reason could describe a key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Unreadable;

/// An encryption key and its MAC key. Wiped when dropped.
///
/// No `Debug` and no `Clone`: it is only a key.
#[derive(Eq)]
pub(crate) struct Key(Zeroizing<[u8; KEY_LEN]>);

/// In constant time, as two [`Secret`]s compare.
impl PartialEq for Key {
    fn eq(&self, other: &Self) -> bool {
        verify_slices_are_equal(self.0.as_slice(), other.0.as_slice()).is_ok()
    }
}

/// The length HKDF fills.
struct KeyLength;

impl hkdf::KeyType for KeyLength {
    fn len(&self) -> usize {
        KEY_LEN
    }
}

impl Key {
    /// The key a token's seed derives: HMAC-SHA256 of the seed under a
    /// fixed name, expanded by HKDF-SHA256 to 64 bytes.
    fn from_seed(seed: &[u8; SEED_LEN]) -> Result<Self, Unreadable> {
        let named = hmac::Key::new(hmac::HMAC_SHA256, b"bitwarden-accesstoken");
        let extracted = hmac::sign(&named, seed);
        let prk = hkdf::Prk::new_less_safe(hkdf::HKDF_SHA256, extracted.as_ref());
        let mut key = Zeroizing::new([0u8; KEY_LEN]);
        prk.expand(&[b"sm-access-token"], KeyLength)
            .and_then(|okm| okm.fill(key.as_mut_slice()))
            .map_err(|_| Unreadable)?;
        Ok(Self(key))
    }

    /// A key from its 64 bytes.
    fn from_bytes(bytes: &[u8]) -> Result<Self, Unreadable> {
        let mut key = Zeroizing::new([0u8; KEY_LEN]);
        if bytes.len() != KEY_LEN {
            return Err(Unreadable);
        }
        key.copy_from_slice(bytes);
        Ok(Self(key))
    }

    /// The bytes `sealed` holds, once its MAC has passed.
    pub(crate) fn open(&self, sealed: &str) -> Result<Zeroizing<Vec<u8>>, Unreadable> {
        let (kind, rest) = sealed.split_once('.').ok_or(Unreadable)?;
        if kind != SEALED_KIND {
            return Err(Unreadable);
        }
        let mut parts = rest.split('|');
        let (Some(iv), Some(ciphertext), Some(mac), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(Unreadable);
        };
        let iv: [u8; IV_LEN] = decode(iv)?.as_slice().try_into().map_err(|_| Unreadable)?;
        let mut data = decode(ciphertext)?;
        let mac = decode(mac)?;
        if mac.len() != MAC_LEN || data.is_empty() {
            return Err(Unreadable);
        }

        let (enc_key, mac_key) = self.0.split_at(ENC_KEY_LEN);
        // The MAC first, compared in constant time: nothing is decrypted
        // unless the holder of the key wrote it.
        let mut signed = Vec::with_capacity(IV_LEN + data.len());
        signed.extend_from_slice(&iv);
        signed.extend_from_slice(&data);
        hmac::verify(&hmac::Key::new(hmac::HMAC_SHA256, mac_key), &signed, &mac)
            .map_err(|_| Unreadable)?;

        let key = UnboundCipherKey::new(&AES_256, enc_key)
            .and_then(PaddedBlockDecryptingKey::cbc_pkcs7)
            .map_err(|_| Unreadable)?;
        let opened = key
            .decrypt(&mut data, DecryptionContext::Iv128(iv.into()))
            .map_err(|_| Unreadable)?
            .len();
        data.truncate(opened);
        Ok(data)
    }

    /// The value `sealed` holds. One that is not UTF-8 is unreadable.
    pub(crate) fn open_text(&self, sealed: &str) -> Result<Secret, Unreadable> {
        let opened = self.open(sealed)?;
        std::str::from_utf8(&opened)
            .map(Secret::new)
            .map_err(|_| Unreadable)
    }

    /// The name `sealed` holds, as plain text: a name is what a person is
    /// shown, never a credential. One that is not UTF-8 is unreadable.
    pub(crate) fn open_name(&self, sealed: &str) -> Result<String, Unreadable> {
        let opened = self.open(sealed)?;
        std::str::from_utf8(&opened)
            .map(str::to_owned)
            .map_err(|_| Unreadable)
    }
}

/// Base64 into a buffer that is wiped when dropped.
fn decode(text: &str) -> Result<Zeroizing<Vec<u8>>, Unreadable> {
    BASE64
        .decode(text)
        .map(Zeroizing::new)
        .map_err(|_| Unreadable)
}

/// A Secrets Manager access token, read into what signs in and what opens
/// the sign-in's answer.
///
/// No `Debug` and no `Clone`: it carries only credentials.
#[derive(PartialEq, Eq)]
pub(crate) struct AccessToken {
    /// The token's id, a lowercase UUID. It is the OAuth client id.
    pub(crate) client_id: String,
    pub(crate) client_secret: Secret,
    /// Opens the organization key the sign-in answers with.
    key: Key,
}

impl AccessToken {
    /// Read a token a person typed or a row held.
    pub(crate) fn read(token: &Secret) -> Result<Self, Unreadable> {
        Self::parse(token.expose())
    }

    /// Read `0.<client id>.<client secret>:<seed>`.
    pub(crate) fn parse(raw: &str) -> Result<Self, Unreadable> {
        if raw.len() > MAX_TOKEN_BYTES {
            return Err(Unreadable);
        }
        let (signs_in, seed) = raw.split_once(':').ok_or(Unreadable)?;
        let mut parts = signs_in.split('.');
        let (Some(version), Some(client_id), Some(client_secret), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(Unreadable);
        };
        if version != TOKEN_VERSION || !is_uuid(client_id) || !client_secret_ok(client_secret) {
            return Err(Unreadable);
        }
        let seed = decode(seed)?;
        let seed: &[u8; SEED_LEN] = seed.as_slice().try_into().map_err(|_| Unreadable)?;
        Ok(Self {
            client_id: client_id.to_ascii_lowercase(),
            client_secret: Secret::new(client_secret),
            key: Key::from_seed(seed)?,
        })
    }

    /// The organization key inside the sign-in's `encrypted_payload`: JSON
    /// with one `encryptionKey`, sealed under this token's key.
    pub(crate) fn organization_key(&self, encrypted_payload: &str) -> Result<Key, Unreadable> {
        #[derive(serde::Deserialize)]
        struct Payload {
            #[serde(rename = "encryptionKey")]
            encryption_key: Secret,
        }
        let opened = self.key.open(encrypted_payload)?;
        let payload: Payload = serde_json::from_slice(&opened).map_err(|_| Unreadable)?;
        Key::from_bytes(&decode(payload.encryption_key.expose())?)
    }
}

/// A client secret is letters and digits. Anything else could not have come
/// from Bitwarden, and it travels in a form body.
fn client_secret_ok(secret: &str) -> bool {
    (1..=128).contains(&secret.len()) && secret.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Whether `text` is a UUID in its usual form: 8-4-4-4-12 hex digits.
pub(crate) fn is_uuid(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

/// Sealing, for tests: what Bitwarden's side does, so a test can stand in
/// for it. Never compiled into the gateway.
#[cfg(test)]
pub(crate) mod testing {
    use aws_lc_rs::cipher::{PaddedBlockEncryptingKey, UnboundCipherKey, AES_256};
    use aws_lc_rs::hmac;
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;

    use super::{AccessToken, DecryptionContext, Key, ENC_KEY_LEN, KEY_LEN, SEED_LEN};

    impl Key {
        /// A key of one repeated byte.
        pub(crate) fn of(byte: u8) -> Self {
            Self::from_bytes(&[byte; KEY_LEN]).expect("64 bytes")
        }

        pub(crate) fn to_base64(&self) -> String {
            STANDARD.encode(self.0.as_slice())
        }

        /// Seal `plain` the way Bitwarden does, under a fresh IV.
        pub(crate) fn seal(&self, plain: &[u8]) -> String {
            let (enc_key, mac_key) = self.0.split_at(ENC_KEY_LEN);
            let key = UnboundCipherKey::new(&AES_256, enc_key)
                .and_then(PaddedBlockEncryptingKey::cbc_pkcs7)
                .expect("an AES-256 key");
            let mut data = plain.to_vec();
            let DecryptionContext::Iv128(iv) = key.encrypt(&mut data).expect("encrypt") else {
                panic!("CBC answers a 128-bit IV");
            };
            let iv: &[u8; 16] = iv.as_ref();
            let mut signed = iv.to_vec();
            signed.extend_from_slice(&data);
            let mac = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, mac_key), &signed);
            format!(
                "2.{}|{}|{}",
                STANDARD.encode(iv),
                STANDARD.encode(&data),
                STANDARD.encode(mac.as_ref())
            )
        }
    }

    /// A token with the given id and seed byte, as text.
    pub(crate) fn token_text(client_id: &str, seed: u8) -> String {
        format!(
            "0.{client_id}.TestClientSecret0123456789:{}",
            STANDARD.encode([seed; SEED_LEN])
        )
    }

    impl AccessToken {
        /// The `encrypted_payload` a sign-in with this token answers, for
        /// the organization key `organization`.
        pub(crate) fn payload_for(&self, organization: &Key) -> String {
            let json = format!(r#"{{"encryptionKey":"{}"}}"#, organization.to_base64());
            self.key.seal(json.as_bytes())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::token_text;
    use super::*;

    const CLIENT_ID: &str = "0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c";

    /// A derivation worked out apart from this code (Python's `hmac` and
    /// `hashlib`), from a seed of the bytes 0 to 15. It pins the name, the
    /// info string, the hash and the length: a change to any of them would
    /// derive another key from every token already issued.
    #[test]
    fn a_seed_derives_the_known_key() {
        let seed: [u8; SEED_LEN] = std::array::from_fn(|i| u8::try_from(i).expect("under 16"));
        let key = Key::from_seed(&seed).expect("derive");
        assert_eq!(
            key.to_base64(),
            "VlYhpAfupv4gyis7ZRhjX6G6Mnw/AQ3I5SKinkyT0UuKGOPCxvOzPMjn8rCk7eKF7nZqudu3bTX+ARBCaa0PmQ=="
        );
    }

    #[test]
    fn a_token_reads_into_its_parts() {
        let token = AccessToken::parse(&token_text(CLIENT_ID, 7)).expect("a token");
        assert_eq!(token.client_id, CLIENT_ID);
        assert_eq!(token.client_secret, "TestClientSecret0123456789");
        // The seed's padding is optional, and the id reads in either case.
        let text = token_text(&CLIENT_ID.to_uppercase(), 7);
        let unpadded = text.trim_end_matches('=');
        assert_ne!(text, unpadded);
        let same = AccessToken::parse(unpadded).expect("a token");
        assert_eq!(same.client_id, CLIENT_ID);
        assert_eq!(same.key.to_base64(), token.key.to_base64());
    }

    #[test]
    fn a_malformed_token_is_unreadable() {
        let good = token_text(CLIENT_ID, 7);
        let (signs_in, seed) = good.split_once(':').expect("a token");
        let long = format!("0.{CLIENT_ID}.{}:{seed}", "a".repeat(MAX_TOKEN_BYTES));
        for bad in [
            String::new(),
            signs_in.to_string(),
            format!("{signs_in}:"),
            format!("{signs_in}:not base64!"),
            format!("{signs_in}:{}", &seed[..8]),
            format!("1{}", &good[1..]),
            format!("0.not-a-uuid.secret:{seed}"),
            format!("0.{CLIENT_ID}.:{seed}"),
            format!("0.{CLIENT_ID}.se cret:{seed}"),
            format!("0.{CLIENT_ID}.secret.extra:{seed}"),
            format!("0.{CLIENT_ID}.sec&ret=1:{seed}"),
            format!("{CLIENT_ID}.secret:{seed}"),
            long,
        ] {
            assert!(AccessToken::parse(&bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn what_was_sealed_opens_and_nothing_else_does() {
        let key = Key::of(3);
        let sealed = key.seal(b"sk-live-value");
        assert_eq!(key.open_text(&sealed).expect("open"), "sk-live-value");
        // A block boundary and the empty text pad and open too.
        for plain in ["", "0123456789abcdef", "0123456789abcdef0"] {
            assert_eq!(
                key.open_text(&key.seal(plain.as_bytes())).expect("open"),
                plain
            );
        }

        // Another key: the MAC fails before anything is decrypted.
        assert_eq!(Key::of(4).open(&sealed).err(), Some(Unreadable));

        let (iv, rest) = sealed[2..].split_once('|').expect("iv");
        let (data, mac) = rest.split_once('|').expect("mac");
        let flipped = |part: &str| {
            let mut bytes = BASE64.decode(part).expect("base64");
            bytes[0] ^= 1;
            base64::engine::general_purpose::STANDARD.encode(bytes)
        };
        for bad in [
            // A changed IV, ciphertext or MAC.
            format!("2.{}|{data}|{mac}", flipped(iv)),
            format!("2.{iv}|{}|{mac}", flipped(data)),
            format!("2.{iv}|{data}|{}", flipped(mac)),
            // Another kind: unauthenticated CBC, and the COSE kind.
            format!("0.{iv}|{data}"),
            format!("0.{iv}|{data}|{mac}"),
            format!("7.{data}"),
            // Not the shape at all.
            format!("2.{iv}|{data}"),
            format!("2.{iv}|{data}|{mac}|{mac}"),
            format!("2.{data}|{data}|{mac}"),
            format!("2.{iv}||{mac}"),
            format!("{iv}|{data}|{mac}"),
            String::new(),
            "2.".to_string(),
        ] {
            assert_eq!(key.open(&bad).err(), Some(Unreadable), "{bad}");
        }
    }

    #[test]
    fn text_that_is_not_utf8_is_unreadable() {
        let key = Key::of(3);
        assert_eq!(
            key.open_text(&key.seal(&[0xff, 0xfe])).err(),
            Some(Unreadable)
        );
    }

    #[test]
    fn a_token_opens_the_organization_key_of_its_own_sign_in() {
        let token = AccessToken::parse(&token_text(CLIENT_ID, 7)).expect("a token");
        let organization = Key::of(9);
        let opened = token
            .organization_key(&token.payload_for(&organization))
            .expect("the organization key");
        assert_eq!(opened.to_base64(), organization.to_base64());

        // Another token's answer does not open.
        let other = AccessToken::parse(&token_text(CLIENT_ID, 8)).expect("a token");
        assert!(token != other, "the seed is part of the credential");
        assert!(other
            .organization_key(&token.payload_for(&organization))
            .is_err());
        // A payload that is not the JSON, or holds a key of another length.
        for bad in [
            token.key.seal(b"not json"),
            token.key.seal(br#"{"encryptionKey":"AAAA"}"#),
            token.key.seal(br#"{"other":"x"}"#),
        ] {
            assert!(token.organization_key(&bad).is_err());
        }
    }

    #[test]
    fn a_uuid_is_its_usual_form_only() {
        assert!(is_uuid(CLIENT_ID));
        assert!(is_uuid(&CLIENT_ID.to_uppercase()));
        for bad in [
            "",
            "0f8c2a1e6b1d4a6e9f3c1d2e3f4a5b6c",
            "0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6",
            "0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6cc",
            "0f8c2a1e-6b1d-4a6e-9f3c_1d2e3f4a5b6c",
            "zf8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c",
            "0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6\u{441}",
            "../../../../../../../../../../../../",
        ] {
            assert!(!is_uuid(bad), "{bad:?}");
        }
    }
}
