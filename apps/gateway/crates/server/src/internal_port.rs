//! The internal port: an optional listener for the API's own calls to the
//! gateway inside a private network (a service mesh that sends no PROXY
//! header and is not a load balancer).
//!
//! The port grants no trust of its own. A connection here is read as it
//! arrives: no PROXY header is read, a forwarded header is never trusted,
//! and every route checks its own secret or key exactly as on the main
//! port. Only the gateway's own routes are served: a proxy request and the
//! address form are refused, so no agent credential is ever taken here.
//! Who may reach this port is the network's rule, and it must never be
//! exposed beyond the API.

/// The internal port's number. Unset: no such listener.
pub const SETTING: &str = "GATEWAY_INTERNAL_PORT";

/// Read the setting. A value that is not a port, `0`, or a port another
/// listener already has stops the boot: one port has one meaning.
pub fn port_from(value: Option<&str>, taken: &[(u16, &str)]) -> Result<Option<u16>, String> {
    crate::port_setting::parse(SETTING, value, taken)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TAKEN: &[(u16, &str)] = &[
        (10255, "the gateway port"),
        (10257, "GATEWAY_FORWARDED_PORT"),
        (10258, "GATEWAY_TLS_ENDED_PORT"),
    ];

    #[test]
    fn unset_or_blank_means_no_listener() {
        assert_eq!(port_from(None, TAKEN), Ok(None));
        assert_eq!(port_from(Some(""), TAKEN), Ok(None));
        assert_eq!(port_from(Some("  "), TAKEN), Ok(None));
    }

    #[test]
    fn the_setting_is_a_port_of_its_own() {
        assert_eq!(port_from(Some("10259"), TAKEN), Ok(Some(10259)));
        assert_eq!(port_from(Some(" 10259 "), TAKEN), Ok(Some(10259)));
        for bad in ["0", "x", "70000", "-1"] {
            assert!(port_from(Some(bad), TAKEN).is_err(), "{bad}");
        }
        for (port, name) in TAKEN {
            let err = port_from(Some(&port.to_string()), TAKEN).unwrap_err();
            assert!(err.contains(name), "{err}");
        }
    }
}
