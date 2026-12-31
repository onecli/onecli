//! The global switches that weaken the gateway's TLS, each read in one place
//! so everything that asks "is it on?" gets the same answer.

/// The variable that turns off upstream TLS verification for every host.
pub const ACCEPT_INVALID_CERTS_VAR: &str = "GATEWAY_DANGER_ACCEPT_INVALID_CERTS";

/// The variable that takes the hybrid post-quantum group out of the TLS
/// handshakes with agents and with the hosts they call.
pub const DISABLE_POST_QUANTUM_VAR: &str = "GATEWAY_DISABLE_POST_QUANTUM_KEY_EXCHANGE";

/// Whether a switch's raw value turns it on. Each switch here weakens TLS
/// for EVERY host, so only an explicit truthy value (`true` or `1`) does. A
/// bare presence check would let `=false` or an empty export weaken it
/// silently.
#[must_use]
pub fn is_on(raw: Option<&str>) -> bool {
    matches!(
        raw.map(str::trim),
        Some(v) if v.eq_ignore_ascii_case("true") || v == "1"
    )
}

/// Whether `GATEWAY_DANGER_ACCEPT_INVALID_CERTS` is on in this process's
/// environment: no upstream certificate is verified, for any host the gateway
/// injects credentials into.
#[must_use]
pub fn accept_invalid_certs_from_env() -> bool {
    is_on(std::env::var(ACCEPT_INVALID_CERTS_VAR).ok().as_deref())
}

/// Whether `GATEWAY_DISABLE_POST_QUANTUM_KEY_EXCHANGE` is on in this
/// process's environment: key exchange is on the classical groups only.
#[must_use]
pub fn post_quantum_disabled_from_env() -> bool {
    is_on(std::env::var(DISABLE_POST_QUANTUM_VAR).ok().as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A presence check would let `=false`, `=0` or an empty export turn a
    /// switch on, and with it TLS verification off for every upstream host.
    #[test]
    fn a_switch_requires_an_explicit_truthy_value() {
        assert!(is_on(Some("true")));
        assert!(is_on(Some("TRUE")));
        assert!(is_on(Some(" 1 ")));
        assert!(!is_on(Some("false")));
        assert!(!is_on(Some("0")));
        assert!(!is_on(Some("")));
        assert!(!is_on(Some("yes")));
        assert!(!is_on(None));
    }
}
