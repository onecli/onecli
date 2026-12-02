//! The TLS-ended port: an optional listener for connections a load
//! balancer has already decrypted (a TLS listener in front, with the
//! public certificate), sent on in plain with a PROXY v2 header.
//!
//! A connection accepted here counts as encrypted: an agent credential is
//! taken, as inside the gateway's own TLS. With the setting on, the main
//! port is the plain path only, so it refuses an agent credential with
//! `use_tls`, as it does when the gateway holds the pair itself. An older
//! token is not refused there.
//!
//! The gateway tells the two apart by the port the connection was accepted
//! on, never by anything the connection sends: a PROXY header's destination
//! is a field a client can write. Who may reach this port is the network's
//! rule (the load balancer's targets only), the same as for the main port.
//!
//! Only HTTP is served here: a balancer that ended TLS sends no PostgreSQL
//! session, and a second TLS layer inside is not expected.

/// The TLS-ended port's number. Unset: no such listener, and the main port
/// behaves as it did.
pub const SETTING: &str = "GATEWAY_TLS_ENDED_PORT";

/// Read the setting. A value that is not a port, `0`, the main port or the
/// forwarded port stops the boot: one port has one meaning.
pub fn port_from(
    value: Option<&str>,
    main_port: u16,
    forwarded_port: Option<u16>,
) -> Result<Option<u16>, String> {
    let mut taken = vec![(main_port, "the gateway port")];
    taken.extend(forwarded_port.map(|p| (p, crate::forwarded::SETTING)));
    crate::port_setting::parse(SETTING, value, &taken)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_setting_is_a_port_of_its_own() {
        assert_eq!(port_from(None, 10255, None), Ok(None));
        assert_eq!(port_from(Some(""), 10255, None), Ok(None));
        assert_eq!(
            port_from(Some("10258"), 10255, Some(10257)),
            Ok(Some(10258))
        );
        assert!(port_from(Some("10255"), 10255, None).is_err());
        assert!(port_from(Some("10257"), 10255, Some(10257)).is_err());
        assert!(port_from(Some("0"), 10255, None).is_err());
        assert!(port_from(Some("tls"), 10255, None).is_err());
    }
}
