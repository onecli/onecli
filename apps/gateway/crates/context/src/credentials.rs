//! Credential families and hashing.
//!
//! Every credential the product makes has a prefix that names its family,
//! and each family is accepted in exactly one place:
//!
//! | prefix        | family                  | accepted by the gateway        |
//! |---------------|-------------------------|--------------------------------|
//! | `oc_agent_`   | an agent session's token | the proxy only               |
//! | `oc_key_`     | a person's managing key | nowhere                        |
//! | `oc_auth_`    | a machine's auth key    | nowhere                        |
//! | `oc_device_`  | a device key            | nowhere                        |
//! | `oc_org_`     | an old organization key | the browser routes             |
//! | `oc_`         | an old workspace key    | the browser routes             |
//!
//! The family is read from the prefix alone, BEFORE any lookup, so a
//! credential of one family is never compared with another family's rows.
//!
//! Hashing is the API's (`packages/api/src/lib/credentials.ts`): the pepper
//! is HKDF-SHA256 of `CREDENTIAL_PEPPER_SECRET` with a label of its own, and
//! a stored hash is the hex HMAC-SHA256 of the whole token under it. Both
//! sides assert the same vectors file, so they cannot drift apart.
//!
//! Nothing here logs. A token, a hash and a pepper never reach a log line or
//! an error text: callers log a family name or a token's id at most.

use ring::{hkdf, hmac};

/// The HKDF label: this key hashes credentials only.
pub const PEPPER_LABEL: &str = "onecli/v3/credential-pepper";

/// The shortest pepper secret accepted, in characters.
pub const PEPPER_MIN_LENGTH: usize = 32;

const TOKEN_ID_LENGTH: usize = 12;
const SECRET_LENGTH: usize = 43;
const SESSION_TOKEN_PREFIX: &str = "oc_agent_";

/// What a token is, from its prefix alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Family {
    /// `oc_agent_`: an agent session's token.
    Session,
    /// `oc_key_`: a person's managing key.
    Key,
    /// `oc_auth_`: a machine identity's auth key. It starts agent sessions
    /// at the API and is never looked up here, so it has no parser and no
    /// hash.
    AuthKey,
    /// `oc_device_`: the key `onecli login` keeps on a person's device. It
    /// manages and starts agent sessions at the API and is never looked up
    /// here, so it has no parser and no hash.
    DeviceKey,
    /// `oc_org_`: an old organization key.
    OldOrgKey,
    /// `oc_`: an old workspace key.
    OldWorkspaceKey,
    /// None of the above. A token of no known prefix lands here and
    /// are refused like any other unknown token.
    Unknown,
}

impl Family {
    /// The family a token's prefix names. The longer prefixes are tried
    /// first: every `oc_agent_` token also starts with `oc_`.
    #[must_use]
    pub fn of(token: &str) -> Self {
        if token.starts_with(SESSION_TOKEN_PREFIX) {
            Self::Session
        } else if token.starts_with("oc_key_") {
            Self::Key
        } else if token.starts_with("oc_auth_") {
            Self::AuthKey
        } else if token.starts_with("oc_device_") {
            Self::DeviceKey
        } else if token.starts_with("oc_org_") {
            Self::OldOrgKey
        } else if token.starts_with("oc_") {
            Self::OldWorkspaceKey
        } else {
            Self::Unknown
        }
    }

    /// A name for the log. Never the token.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Session => "session_token",
            Self::Key => "managing_key",
            Self::AuthKey => "auth_key",
            Self::DeviceKey => "device_key",
            Self::OldOrgKey => "old_org_key",
            Self::OldWorkspaceKey => "old_workspace_key",
            Self::Unknown => "unknown",
        }
    }
}

/// The id inside an `oc_agent_` credential, when the token is exactly
/// `oc_agent_<12 of a-z2-7>_<43 of 0-9A-Za-z>`. `None` for any other shape:
/// such a token is refused without a lookup.
#[must_use]
pub fn session_token_id(token: &str) -> Option<&str> {
    let rest = token.strip_prefix(SESSION_TOKEN_PREFIX)?;
    let (id, secret) = rest.split_once('_')?;
    let id_ok = id.len() == TOKEN_ID_LENGTH
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || (b'2'..=b'7').contains(&b));
    let secret_ok =
        secret.len() == SECRET_LENGTH && secret.bytes().all(|b| b.is_ascii_alphanumeric());
    (id_ok && secret_ok).then_some(id)
}

/// Whether the token is exactly an old key: `oc_` or `oc_org_`, then 64
/// lowercase hex characters. Only this shape is looked up by its hash, the
/// same rule as the API's `parseCredential`.
#[must_use]
pub fn is_old_key_shape(token: &str) -> bool {
    let body = token
        .strip_prefix("oc_org_")
        .or_else(|| token.strip_prefix("oc_"));
    body.is_some_and(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// Milliseconds since the epoch, by this process's clock.
#[must_use]
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// Whether a credential that stops at `expires_at_ms` has stopped by
/// `now_ms`. The moment itself counts as stopped, as in the API.
#[must_use]
pub fn is_expired(expires_at_ms: Option<i64>, now_ms: i64) -> bool {
    expires_at_ms.is_some_and(|at| at <= now_ms)
}

/// Which pepper a token checked out under.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PepperMatch {
    Current,
    /// An earlier value, still listed. The caller stores the hash again
    /// under the current one, so the earlier value can be dropped later.
    Old,
}

/// Hashes and checks credentials. Holds the derived keys only, the current
/// one first, never the secrets they came from.
pub struct CredentialHasher {
    keys: Vec<hmac::Key>,
}

// Written by hand: a key must never be one `?` away from a log line.
impl std::fmt::Debug for CredentialHasher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CredentialHasher")
            .field("keys", &self.keys.len())
            .finish()
    }
}

/// A length as the API counts it (`String.length`), so the two sides agree
/// on what "32 characters" means for any input.
fn js_length(value: &str) -> usize {
    value.encode_utf16().count()
}

fn is_usable(source: &str) -> bool {
    js_length(source) >= PEPPER_MIN_LENGTH
}

/// HKDF-SHA256 of the source secret, empty salt, the label as info, 32 bytes.
fn derive_pepper(source: &str) -> [u8; 32] {
    let info = [PEPPER_LABEL.as_bytes()];
    let mut out = [0u8; 32];
    hkdf::Salt::new(hkdf::HKDF_SHA256, &[])
        .extract(source.as_bytes())
        .expand(&info, hkdf::HKDF_SHA256)
        .and_then(|okm| okm.fill(&mut out))
        .expect("32 bytes is a valid HKDF-SHA256 output length");
    out
}

fn to_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[usize::from(b >> 4)] as char);
        out.push(DIGITS[usize::from(b & 0x0f)] as char);
    }
    out
}

/// Lowercase hex to bytes. `None` for anything else.
fn from_hex(hex: &str) -> Option<Vec<u8>> {
    let digit = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    };
    let bytes = hex.as_bytes();
    if !bytes.len().is_multiple_of(2) {
        return None;
    }
    bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| Some((digit(pair[0])? << 4) | digit(pair[1])?))
        .collect()
}

impl CredentialHasher {
    /// From the pepper secret and its earlier values (comma-separated), the
    /// same rules as the API's `pepperCandidates`: no usable current value
    /// means no key at all, an earlier value alone is not enough, and
    /// earlier values that are too short or repeat the current one are
    /// ignored.
    #[must_use]
    pub fn new(current: &str, old: &str) -> Self {
        if !is_usable(current) {
            return Self { keys: Vec::new() };
        }
        let mut sources = vec![current];
        for value in old.split(',').map(str::trim) {
            if is_usable(value) && !sources.contains(&value) {
                sources.push(value);
            }
        }
        let keys = sources
            .into_iter()
            .map(|source| hmac::Key::new(hmac::HMAC_SHA256, &derive_pepper(source)))
            .collect();
        Self { keys }
    }

    /// From `CREDENTIAL_PEPPER_SECRET` and `CREDENTIAL_PEPPER_SECRET_OLD`.
    #[must_use]
    pub fn from_env() -> Self {
        Self::new(
            &std::env::var("CREDENTIAL_PEPPER_SECRET").unwrap_or_default(),
            &std::env::var("CREDENTIAL_PEPPER_SECRET_OLD").unwrap_or_default(),
        )
    }

    /// One that can hash nothing: every hashed credential is refused.
    #[must_use]
    pub fn disabled() -> Self {
        Self { keys: Vec::new() }
    }

    /// Whether this gateway can check hashed credentials at all. When it
    /// cannot, every one of them is refused: there is no other way in.
    #[must_use]
    pub fn can_hash(&self) -> bool {
        !self.keys.is_empty()
    }

    /// The token's hash under the current pepper. `None` when there is none.
    #[must_use]
    pub fn hash(&self, token: &str) -> Option<String> {
        self.keys
            .first()
            .map(|key| to_hex(hmac::sign(key, token.as_bytes()).as_ref()))
    }

    /// The token's hash under each pepper, the current one first. For
    /// looking a row up by hash while earlier values are still listed.
    #[must_use]
    pub fn hash_candidates(&self, token: &str) -> Vec<String> {
        self.keys
            .iter()
            .map(|key| to_hex(hmac::sign(key, token.as_bytes()).as_ref()))
            .collect()
    }

    /// Which pepper `token` hashes to `stored_hash` under, or `None`. Each
    /// compare is constant-time, and every candidate is compared, so the
    /// timing does not say which one matched.
    #[must_use]
    pub fn matches(&self, token: &str, stored_hash: &str) -> Option<PepperMatch> {
        let stored = from_hex(stored_hash)?;
        let mut found = None;
        for (index, key) in self.keys.iter().enumerate() {
            let equal = hmac::verify(key, token.as_bytes(), &stored).is_ok();
            if equal && found.is_none() {
                found = Some(if index == 0 {
                    PepperMatch::Current
                } else {
                    PepperMatch::Old
                });
            }
        }
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A token of no family OneCLI makes.
    const NOT_A_ONECLI_TOKEN: &str = "not-a-onecli-token";

    const SOURCE: &str = "pepper-vector-source-0123456789abcdefghijklmnopq";
    const OTHER: &str = "another-pepper-source-0123456789abcdefghijklmnop";
    /// A well-formed session token for these tests, built here from its
    /// parts so the file holds no whole token. Not a real one.
    static SESSION_TOKEN: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        format!(
            "{SESSION_TOKEN_PREFIX}{}_{}",
            "z".repeat(12),
            "0".repeat(43)
        )
    });

    /// A text field of the vectors file: a string, or an array of parts
    /// joined in order (so a long token can be split across lines).
    fn text(value: &serde_json::Value) -> String {
        match value {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Array(parts) => parts
                .iter()
                .map(|part| part.as_str().expect("a part is a string").to_string())
                .collect(),
            other => panic!("expected a string or an array of strings, got {other}"),
        }
    }

    fn vectors() -> serde_json::Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../packages/api/src/lib/credentials-vectors.json"
        );
        let raw = std::fs::read_to_string(path).expect("the shared vectors file");
        serde_json::from_str(&raw).expect("the vectors file is JSON")
    }

    #[test]
    fn a_vector_field_reads_as_a_string_or_as_parts_joined_in_order() {
        let whole = serde_json::json!("oc_agent_abc");
        let parts = serde_json::json!(["oc_", "agent_", "abc"]);
        assert_eq!(text(&whole), "oc_agent_abc");
        assert_eq!(text(&parts), "oc_agent_abc");
        // In order: the same parts another way round are another token.
        assert_ne!(
            text(&serde_json::json!(["agent_", "oc_", "abc"])),
            text(&whole)
        );
    }

    /// The API asserts the same file (`credentials.test.ts`). A change to
    /// the label, the salt, the output length or the HMAC fails here.
    #[test]
    fn derives_the_pepper_and_hashes_every_shared_vector_as_the_api_does() {
        let vectors = vectors();
        assert_eq!(text(&vectors["label"]), PEPPER_LABEL);
        let cases = vectors["cases"].as_array().expect("cases");
        assert_eq!(cases.len(), 12, "the vectors file changed its cases");
        let mut kinds = std::collections::BTreeSet::new();
        let mut sources = std::collections::BTreeSet::new();
        let mut usable = 0;
        for case in cases {
            let (source, token) = (text(&case["source"]), text(&case["token"]));
            let pepper = derive_pepper(&source);
            assert_eq!(
                to_hex(&pepper),
                text(&case["pepper"]),
                "pepper for source #{}",
                sources.len()
            );
            let hash = text(&case["hash"]);
            // The HMAC itself, for every source.
            let key = hmac::Key::new(hmac::HMAC_SHA256, &pepper);
            assert_eq!(to_hex(hmac::sign(&key, token.as_bytes()).as_ref()), hash);
            // Through the hasher, which takes a source of 32 characters or
            // more. One source in the file is shorter: it pins the
            // derivation only, and the hasher must refuse it.
            let hasher = CredentialHasher::new(&source, "");
            if js_length(&source) >= PEPPER_MIN_LENGTH {
                usable += 1;
                assert_eq!(hasher.hash(&token).as_deref(), Some(hash.as_str()));
                assert_eq!(hasher.matches(&token, &hash), Some(PepperMatch::Current));
            } else {
                assert!(!hasher.can_hash());
                assert_eq!(hasher.matches(&token, &hash), None);
            }
            kinds.insert(text(&case["kind"]));
            sources.insert(source);
        }
        assert_eq!(usable, 8, "cases that went through the hasher");
        assert_eq!(
            kinds.into_iter().collect::<Vec<_>>(),
            ["agentSession", "key", "legacy"]
        );
        assert_eq!(sources.len(), 3);
    }

    #[test]
    fn names_each_family_from_its_prefix() {
        for (token, family) in [
            ("oc_agent_x", Family::Session),
            ("oc_key_x", Family::Key),
            ("oc_auth_x", Family::AuthKey),
            ("oc_auth_", Family::AuthKey),
            ("oc_device_x", Family::DeviceKey),
            ("oc_device_", Family::DeviceKey),
            ("oc_org_x", Family::OldOrgKey),
            ("oc_x", Family::OldWorkspaceKey),
            ("oc_", Family::OldWorkspaceKey),
            (NOT_A_ONECLI_TOKEN, Family::Unknown),
            // Exact, not fuzzy.
            ("OC_AGENT_x", Family::Unknown),
            ("oc-agent-x", Family::Unknown),
            (" oc_agent_x", Family::Unknown),
            ("", Family::Unknown),
            ("null", Family::Unknown),
        ] {
            assert_eq!(Family::of(token), family, "{token:?}");
        }
        // A near miss of a new prefix is an old workspace key by prefix. It
        // is then looked up as one, and only in the old keys' own table.
        assert_eq!(Family::of("oc_agent"), Family::OldWorkspaceKey);
        assert_eq!(Family::of("oc_keys_x"), Family::OldWorkspaceKey);
        assert_eq!(Family::of("oc_auth"), Family::OldWorkspaceKey);
    }

    #[test]
    fn reads_the_id_of_an_exact_session_token_only() {
        assert_eq!(session_token_id(&SESSION_TOKEN), Some("zzzzzzzzzzzz"));
        let secret = "0".repeat(43);
        for bad in [
            // Another family with the same body.
            format!("oc_key_zzzzzzzzzzzz_{secret}"),
            format!("{NOT_A_ONECLI_TOKEN}_zzzzzzzzzzzz_{secret}"),
            // The id: wrong length, wrong alphabet.
            format!("oc_agent_zzzzzzzzzzz_{secret}"),
            format!("oc_agent_zzzzzzzzzzzzz_{secret}"),
            format!("oc_agent_ZZZZZZZZZZZZ_{secret}"),
            format!("oc_agent_zzzzzzzzzzz1_{secret}"),
            format!("oc_agent_zzzzzzzzzzz%_{secret}"),
            // The secret: wrong length, wrong alphabet, a second part.
            format!("oc_agent_zzzzzzzzzzzz_{}", "0".repeat(42)),
            format!("oc_agent_zzzzzzzzzzzz_{}", "0".repeat(44)),
            format!("oc_agent_zzzzzzzzzzzz_{}-", "0".repeat(42)),
            format!("oc_agent_zzzzzzzzzzzz_{}_", "0".repeat(42)),
            "oc_agent_zzzzzzzzzzzz".to_string(),
            "oc_agent_".to_string(),
            String::new(),
        ] {
            assert_eq!(session_token_id(&bad), None, "{bad:?}");
        }
    }

    #[test]
    fn knows_the_exact_shape_of_an_old_key() {
        let hex = "ab".repeat(32);
        assert!(is_old_key_shape(&format!("oc_{hex}")));
        assert!(is_old_key_shape(&format!("oc_org_{hex}")));
        for bad in [
            format!("oc_{}", "AB".repeat(32)),
            format!("oc_{}", "ab".repeat(31)),
            format!("oc_{hex}0"),
            format!("oc_key_{hex}"),
            format!("{NOT_A_ONECLI_TOKEN}_{hex}"),
            "oc_e2e_test".to_string(),
            String::new(),
        ] {
            assert!(!is_old_key_shape(&bad), "{bad:?}");
        }
    }

    #[test]
    fn expiry_counts_the_moment_itself_as_stopped() {
        assert!(!is_expired(None, i64::MAX));
        assert!(!is_expired(Some(1_001), 1_000));
        assert!(is_expired(Some(1_000), 1_000));
        assert!(is_expired(Some(999), 1_000));
    }

    #[test]
    fn no_usable_pepper_hashes_and_matches_nothing() {
        let good = CredentialHasher::new(SOURCE, "")
            .hash(&SESSION_TOKEN)
            .expect("a hash");
        for (current, old) in [
            ("", ""),
            ("short", ""),
            // 31 characters: one short.
            ("0123456789012345678901234567890", ""),
            // An earlier value alone is not enough.
            ("", SOURCE),
            ("short", SOURCE),
        ] {
            let hasher = CredentialHasher::new(current, old);
            assert!(!hasher.can_hash(), "{current:?} / {old:?}");
            assert_eq!(hasher.hash(&SESSION_TOKEN), None);
            assert!(hasher.hash_candidates(&SESSION_TOKEN).is_empty());
            assert_eq!(hasher.matches(&SESSION_TOKEN, &good), None);
        }
        assert!(!CredentialHasher::disabled().can_hash());
        // 32 characters is enough.
        assert!(CredentialHasher::new("01234567890123456789012345678901", "").can_hash());
    }

    #[test]
    fn an_earlier_pepper_matches_only_while_it_is_listed() {
        let under_old = CredentialHasher::new(OTHER, "")
            .hash(&SESSION_TOKEN)
            .expect("a hash");
        let rotated = CredentialHasher::new(SOURCE, OTHER);
        assert_eq!(
            rotated.matches(&SESSION_TOKEN, &under_old),
            Some(PepperMatch::Old)
        );
        assert_eq!(
            rotated.matches(
                &SESSION_TOKEN,
                &rotated.hash(&SESSION_TOKEN).expect("a hash")
            ),
            Some(PepperMatch::Current)
        );
        assert_eq!(rotated.hash_candidates(&SESSION_TOKEN).len(), 2);
        assert_eq!(rotated.hash_candidates(&SESSION_TOKEN)[1], under_old);
        // Dropped from the list: the same stored hash no longer matches.
        assert_eq!(
            CredentialHasher::new(SOURCE, "").matches(&SESSION_TOKEN, &under_old),
            None
        );
    }

    #[test]
    fn earlier_values_are_trimmed_deduplicated_and_dropped_when_short() {
        let listed = format!(" {OTHER} ,short,,{SOURCE},{OTHER}");
        let hasher = CredentialHasher::new(SOURCE, &listed);
        // The current one, then OTHER once. "short", the blank and the
        // repeats add nothing.
        assert_eq!(hasher.hash_candidates(&SESSION_TOKEN).len(), 2);
    }

    #[test]
    fn a_wrong_token_or_a_broken_stored_hash_never_matches() {
        let hasher = CredentialHasher::new(SOURCE, "");
        let hash = hasher.hash(&SESSION_TOKEN).expect("a hash");
        assert_eq!(
            hasher.matches(&SESSION_TOKEN, &hash),
            Some(PepperMatch::Current)
        );
        let mut other = SESSION_TOKEN.to_string();
        other.pop();
        other.push('2');
        assert_eq!(hasher.matches(&other, &hash), None);
        for broken in [
            String::new(),
            hash[..62].to_string(),
            format!("{hash}00"),
            hash.to_uppercase(),
            format!("{}zz", &hash[..62]),
            SESSION_TOKEN.to_string(),
        ] {
            assert_eq!(hasher.matches(&SESSION_TOKEN, &broken), None, "{broken:?}");
        }
    }

    #[test]
    fn debug_output_holds_no_key_material() {
        let hasher = CredentialHasher::new(SOURCE, OTHER);
        let shown = format!("{hasher:?}");
        assert_eq!(shown, "CredentialHasher { keys: 2 }");
        assert!(!shown.contains(&to_hex(&derive_pepper(SOURCE))));
    }

    #[test]
    fn hex_round_trips_and_refuses_what_is_not_lowercase_hex() {
        assert_eq!(to_hex(&[0x00, 0x0f, 0xa5, 0xff]), "000fa5ff");
        assert_eq!(from_hex("000fa5ff"), Some(vec![0x00, 0x0f, 0xa5, 0xff]));
        assert_eq!(from_hex(""), Some(vec![]));
        for bad in ["0", "0g", "0F", " 0", "000"] {
            assert_eq!(from_hex(bad), None, "{bad:?}");
        }
    }
}
