//! `SECRET_ENCRYPTION_KEYS_OLD`: local keys a v2 value may still name while
//! a key is rotated. New values are always sealed under
//! `SECRET_ENCRYPTION_KEY`. An old key only opens a v2 value whose id names
//! it, and never opens a 3-part value (that format has no id, so it opens
//! with the current key only, and is never tried against old keys).
//!
//! The API reads the same setting by the same rule
//! (`packages/api/src/lib/crypto-old-keys.ts`), and both refuse the same
//! settings with the same words. A refusal names the setting and the
//! entry's place, never a value: an entry is a key.

use std::fmt;

use base64::Engine;

use crate::v2::local_key_id;
use crate::KEY_LEN;

/// The name of the setting, the same one the API reads.
pub const OLD_KEYS_SETTING: &str = "SECRET_ENCRYPTION_KEYS_OLD";

/// Why the old keys setting is refused. Carries places, never bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BadOldKeys {
    /// The setting is set while `SECRET_ENCRYPTION_KEY` is not.
    NoCurrentKey,
    /// The entry at this place (1-based) is not base64 of 32 bytes.
    NotAKey(usize),
    /// The entry at this place is the current key.
    SameAsCurrent(usize),
    /// The entry at the second place repeats the one at the first.
    Repeated(usize, usize),
}

/// `1st`, `2nd`, `3rd`, `4th`, ... `11th`, `12th`, `13th`, `21st`.
pub(crate) fn ordinal(n: usize) -> String {
    let suffix = match (n % 10, n % 100) {
        (_, 11..=13) => "th",
        (1, _) => "st",
        (2, _) => "nd",
        (3, _) => "rd",
        _ => "th",
    };
    format!("{n}{suffix}")
}

impl fmt::Display for BadOldKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let s = OLD_KEYS_SETTING;
        match self {
            Self::NoCurrentKey => write!(
                f,
                "{s} is set, but SECRET_ENCRYPTION_KEY is not. Old keys only open \
                 values next to a current key: set SECRET_ENCRYPTION_KEY, or unset {s}."
            ),
            Self::NotAKey(at) => write!(
                f,
                "{s}: the {} entry is not a base64 key of 32 bytes. Entries are \
                 separated by commas.",
                ordinal(*at)
            ),
            Self::SameAsCurrent(at) => write!(
                f,
                "{s}: the {} entry is the same as SECRET_ENCRYPTION_KEY. List only \
                 keys that were current before.",
                ordinal(*at)
            ),
            Self::Repeated(first, again) => write!(
                f,
                "{s}: the {} entry repeats the {} entry. List each old key once.",
                ordinal(*again),
                ordinal(*first)
            ),
        }
    }
}

impl std::error::Error for BadOldKeys {}

/// An old key: its v2 id and its 32 bytes.
pub(crate) struct OldKey {
    pub(crate) id: String,
    pub(crate) bytes: zeroize::Zeroizing<Vec<u8>>,
}

/// Parse the setting against the current key's bytes. Unset or blank is no
/// old keys. Entries are comma separated, and blanks around an entry are
/// trimmed. `current` is `None` when `SECRET_ENCRYPTION_KEY` is not set.
pub(crate) fn parse_old_keys(
    raw: Option<&str>,
    current: Option<&[u8]>,
) -> Result<Vec<OldKey>, BadOldKeys> {
    let raw = raw.map(str::trim).unwrap_or_default();
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    let Some(current) = current else {
        return Err(BadOldKeys::NoCurrentKey);
    };
    let current_id = local_key_id(current);
    let mut keys: Vec<OldKey> = Vec::new();
    for (index, entry) in raw.split(',').enumerate() {
        let at = index + 1;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(entry.trim())
            .map(zeroize::Zeroizing::new)
            .map_err(|_| BadOldKeys::NotAKey(at))?;
        if bytes.len() != KEY_LEN {
            return Err(BadOldKeys::NotAKey(at));
        }
        let id = local_key_id(&bytes);
        if id == current_id {
            return Err(BadOldKeys::SameAsCurrent(at));
        }
        if let Some(first) = keys.iter().position(|k| k.id == id) {
            return Err(BadOldKeys::Repeated(first + 1, at));
        }
        keys.push(OldKey { id, bytes });
    }
    Ok(keys)
}
