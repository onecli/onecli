//! A credential's plain value.
//!
//! [`Secret`] is the one type the gateway holds a decrypted value in. It is
//! built so the usual ways a value leaks do not compile or print nothing:
//!
//! - `Debug` and `Display` print `Secret(***)`, so a `?secret` or `{secret}`
//!   in a log line shows no part of it.
//! - It has no `Serialize`. A struct that holds one cannot be written to a
//!   cache, a log or a response body by accident.
//! - It wipes its heap buffer when dropped (`zeroize`).
//! - `==` takes the same time wherever two values of one length differ.
//!
//! [`Secret::expose`] is the one way to read the value. Each call is a place
//! where the value leaves the type, so the number of calls per crate is pinned
//! by `tests/expose_pin.rs`: a new call fails that test until the pin is
//! raised in review.
//!
//! What this does not cover: copies made after `expose`, for example a header
//! value or request body bytes built by `hyper` and `reqwest` while sending.
//! Those are not wiped.

use std::fmt;

use aws_lc_rs::constant_time::verify_slices_are_equal;
use serde::{Deserialize, Deserializer};
use zeroize::Zeroizing;

/// What `Debug` and `Display` print for every [`Secret`].
pub const REDACTED: &str = "Secret(***)";

/// A plain credential value. See the crate docs.
#[derive(Clone, Eq, Default)]
pub struct Secret(Zeroizing<String>);

impl Secret {
    /// Wrap a plain value.
    #[must_use]
    pub fn new(value: impl Into<String>) -> Self {
        Self(Zeroizing::new(value.into()))
    }

    /// Read the plain value. Every call is counted (see the crate docs).
    #[must_use]
    pub fn expose(&self) -> &str {
        self.0.as_str()
    }

    /// True when the value is empty. Reads nothing else about it.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl From<String> for Secret {
    fn from(value: String) -> Self {
        Self::new(value)
    }
}

impl From<&str> for Secret {
    fn from(value: &str) -> Self {
        Self::new(value)
    }
}

impl PartialEq for Secret {
    fn eq(&self, other: &Self) -> bool {
        self == other.0.as_str()
    }
}

/// Equality with a plain string, for checks and tests. It prints nothing.
impl PartialEq<str> for Secret {
    fn eq(&self, other: &str) -> bool {
        verify_slices_are_equal(self.0.as_bytes(), other.as_bytes()).is_ok()
    }
}

impl PartialEq<&str> for Secret {
    fn eq(&self, other: &&str) -> bool {
        self == *other
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED)
    }
}

impl fmt::Display for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED)
    }
}

/// Read from a decrypted JSON blob. There is no `Serialize`, on purpose.
impl<'de> Deserialize<'de> for Secret {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Self::new)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALUE: &str = "sk-live-do-not-print";

    #[test]
    fn debug_and_display_print_no_part_of_the_value() {
        let secret = Secret::new(VALUE);
        assert_eq!(format!("{secret:?}"), REDACTED);
        assert_eq!(format!("{secret}"), REDACTED);
        assert_eq!(format!("{:?}", Some(secret.clone())), "Some(Secret(***))");
        assert!(!format!("{:#?}", vec![secret]).contains("do-not-print"));
    }

    #[test]
    fn expose_reads_the_value() {
        let secret = Secret::from(VALUE.to_string());
        assert_eq!(secret.expose(), VALUE);
        assert!(secret == VALUE);
        assert!(!secret.is_empty());
        assert!(Secret::default().is_empty());
    }

    #[test]
    fn equality_is_of_the_whole_value() {
        let secret = Secret::new(VALUE);
        assert!(secret == secret.clone());
        for other in [
            "",
            "sk-live-do-not-prinT",
            "sk-live",
            "Sk-live-do-not-print",
        ] {
            assert!(secret != Secret::new(other));
            assert!(secret != other);
        }
        assert!(Secret::default() == Secret::new(""));
    }

    #[test]
    fn deserializes_from_a_json_string() {
        let secret: Secret = serde_json::from_str("\"abc\"").expect("parse");
        assert_eq!(secret, "abc");
    }

    #[test]
    fn a_struct_holding_a_secret_prints_redacted() {
        #[derive(Debug)]
        #[allow(dead_code)]
        struct Holder {
            name: &'static str,
            value: Secret,
        }
        let rendered = format!(
            "{:?}",
            Holder {
                name: "authorization",
                value: Secret::new(VALUE),
            }
        );
        assert!(rendered.contains("authorization"));
        assert!(!rendered.contains(VALUE));
    }
}
