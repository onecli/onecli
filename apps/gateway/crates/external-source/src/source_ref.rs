//! A reference to one value in a source, checked against its provider's
//! rules before anything reads it.
//!
//! Each provider owns its grammar (`onepassword::parse_ref`,
//! `bitwarden::parse_ref`, `keepersecurity::parse_ref`). This module holds what they share: the type, the
//! scheme split and the segment checks. The cases every parser must accept
//! and refuse live in `source_ref_vectors.json`, read by these tests and by
//! the API's schema tests, so both sides agree on one list.

/// A reference that passed its provider's parser. Only a parser makes one,
/// so holding a `SourceRef` means the text is safe to send to its provider.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SourceRef {
    text: Box<str>,
}

/// The reference does not follow its provider's grammar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidRef;

impl SourceRef {
    /// Wrap text a provider's parser has checked.
    pub(crate) fn checked(text: &str) -> Self {
        Self { text: text.into() }
    }

    /// The reference as stored.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.text
    }

    /// The `/`-separated segments after the scheme.
    pub(crate) fn segments(&self) -> std::str::Split<'_, char> {
        let rest = self.text.split_once("://").map_or("", |(_, rest)| rest);
        rest.split('/')
    }
}

/// The segments of `raw` after `scheme` (`op`, `bw`), or `None` when the
/// scheme is not that one.
pub(crate) fn segments_after<'a>(raw: &'a str, scheme: &str) -> Option<std::str::Split<'a, char>> {
    let rest = raw.strip_prefix(scheme)?.strip_prefix("://")?;
    Some(rest.split('/'))
}

/// Whether a segment is `.` or `..`: never a valid segment, so no
/// reference can name a step up or a step in place.
pub(crate) fn is_dot_segment(segment: &str) -> bool {
    matches!(segment, "." | "..")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Vector {
        provider: String,
        #[serde(rename = "ref")]
        text: String,
    }

    #[derive(serde::Deserialize)]
    struct Vectors {
        valid: Vec<Vector>,
        invalid: Vec<Vector>,
    }

    fn parse(provider: &str, raw: &str) -> Result<SourceRef, InvalidRef> {
        match provider {
            crate::onepassword::PROVIDER => crate::onepassword::parse_ref(raw),
            crate::bitwarden::PROVIDER => crate::bitwarden::parse_ref(raw),
            crate::keepersecurity::PROVIDER => crate::keepersecurity::parse_ref(raw),
            other => panic!("a vector names an unknown provider: {other}"),
        }
    }

    fn vectors() -> Vectors {
        serde_json::from_str(include_str!("source_ref_vectors.json")).expect("the vectors file")
    }

    #[test]
    fn every_valid_vector_parses_to_itself() {
        let vectors = vectors();
        assert!(!vectors.valid.is_empty());
        for v in vectors.valid {
            let parsed = parse(&v.provider, &v.text)
                .unwrap_or_else(|_| panic!("refused {} {:?}", v.provider, v.text));
            assert_eq!(parsed.as_str(), v.text);
        }
    }

    #[test]
    fn every_invalid_vector_is_refused() {
        let vectors = vectors();
        assert!(!vectors.invalid.is_empty());
        for v in vectors.invalid {
            assert_eq!(
                parse(&v.provider, &v.text),
                Err(InvalidRef),
                "{} {:?}",
                v.provider,
                v.text
            );
        }
    }
}
