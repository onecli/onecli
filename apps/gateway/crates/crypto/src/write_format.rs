//! Which format NEW stored values are written in. Readers accept every
//! format always, whatever this says.
//!
//! * `v2` (the default, also when unset or blank): `v2.<key id>.<body>`,
//!   bound to its owner. A build from before v2 cannot read it.
//! * `v1`: the format from before v2 (3 parts with a local key, 4 parts with
//!   an envelope backend), which opens for any owner. For a deploy that must
//!   keep an older build able to read what this one writes.
//!
//! The API reads the same setting by the same rule
//! (`packages/api/src/lib/ciphertext-write-format.ts`). Set both the same:
//! each writes stored values, and each must be readable by the other.

use std::fmt;

/// The name of the setting, the same one the API reads.
pub const WRITE_FORMAT_SETTING: &str = "SECRET_ENCRYPTION_FORMAT";

/// The format new stored values are written in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WriteFormat {
    /// `v2.<key id>.<body>`, bound to its owner.
    #[default]
    V2,
    /// The format from before v2, which opens for any owner.
    V1,
}

/// The setting holds something other than `v2`, `v1` or nothing. Carries
/// nothing: what was set could be a pasted secret, so it is never shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BadWriteFormat;

impl fmt::Display for BadWriteFormat {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{WRITE_FORMAT_SETTING} must be \"v2\" or \"v1\". \"v2\" (the default) writes \
             new stored values in the current format. \"v1\" writes the older format, for \
             a deploy that still runs a build from before v2. Unset it to use the default."
        )
    }
}

impl std::error::Error for BadWriteFormat {}

impl WriteFormat {
    /// Parse the setting. Unset or blank is the default, `v2`. Anything but
    /// `v2` or `v1` is refused: a typo must never pick a format silently.
    pub fn parse(raw: Option<&str>) -> Result<Self, BadWriteFormat> {
        match raw.map(str::trim).unwrap_or_default() {
            "" | "v2" => Ok(Self::V2),
            "v1" => Ok(Self::V1),
            _ => Err(BadWriteFormat),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unset_and_blank_are_the_new_format() {
        assert_eq!(WriteFormat::parse(None), Ok(WriteFormat::V2));
        assert_eq!(WriteFormat::parse(Some("")), Ok(WriteFormat::V2));
        assert_eq!(WriteFormat::parse(Some("  ")), Ok(WriteFormat::V2));
        assert_eq!(WriteFormat::default(), WriteFormat::V2);
    }

    #[test]
    fn the_two_values_parse() {
        assert_eq!(WriteFormat::parse(Some("v2")), Ok(WriteFormat::V2));
        assert_eq!(WriteFormat::parse(Some("v1")), Ok(WriteFormat::V1));
        assert_eq!(WriteFormat::parse(Some(" v1 ")), Ok(WriteFormat::V1));
    }

    #[test]
    fn anything_else_is_refused_and_never_shown() {
        for bad in ["V2", "V1", "2", "1", "v3", "old", "new", "true", "v1,v2"] {
            let err = WriteFormat::parse(Some(bad)).expect_err(bad);
            let message = err.to_string();
            assert!(message.contains(WRITE_FORMAT_SETTING), "{message}");
            assert!(message.contains("\"v2\" or \"v1\""), "{message}");
        }
        // What was set never reaches the message.
        // Built here, so the file holds no key-shaped literal.
        let secret_looking = ["sk", "pasted-by-mistake", "0123456789"].join("-");
        let message = WriteFormat::parse(Some(&secret_looking))
            .expect_err("bad")
            .to_string();
        assert!(!message.contains(&secret_looking), "{message}");
    }
}
