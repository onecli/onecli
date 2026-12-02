//! The global switch that turns off upstream certificate checks, read in one
//! place so everything that asks "is it on?" gets the same answer.

/// The variable that turns off upstream TLS verification for every host.
pub const ACCEPT_INVALID_CERTS_VAR: &str = "GATEWAY_DANGER_ACCEPT_INVALID_CERTS";

/// `GATEWAY_DANGER_ACCEPT_INVALID_CERTS` disables upstream TLS verification
/// for EVERY host the gateway injects credentials into, so only an explicit
/// truthy value (`true` or `1`) enables it. A bare presence check would turn
/// `=false` or an empty export into a gateway that silently verifies nothing.
#[must_use]
pub fn parse_accept_invalid_certs(raw: Option<&str>) -> bool {
    matches!(
        raw.map(str::trim),
        Some(v) if v.eq_ignore_ascii_case("true") || v == "1"
    )
}

/// Whether the switch is on in this process's environment.
#[must_use]
pub fn accept_invalid_certs_from_env() -> bool {
    parse_accept_invalid_certs(std::env::var(ACCEPT_INVALID_CERTS_VAR).ok().as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A presence check would let `=false`, `=0` or an empty export turn
    /// off TLS verification for every upstream host.
    #[test]
    fn accept_invalid_certs_requires_explicit_truthy_value() {
        assert!(parse_accept_invalid_certs(Some("true")));
        assert!(parse_accept_invalid_certs(Some("TRUE")));
        assert!(parse_accept_invalid_certs(Some(" 1 ")));
        assert!(!parse_accept_invalid_certs(Some("false")));
        assert!(!parse_accept_invalid_certs(Some("0")));
        assert!(!parse_accept_invalid_certs(Some("")));
        assert!(!parse_accept_invalid_certs(Some("yes")));
        assert!(!parse_accept_invalid_certs(None));
    }
}
