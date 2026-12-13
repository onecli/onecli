//! The forwarded port: an optional second listener for an HTTP load
//! balancer (or reverse proxy) that ends TLS and says who the client is in
//! `X-Forwarded-For` and `X-Forwarded-Proto`.
//!
//! Trust belongs to the port, not to the process. The main port is where
//! clients connect directly, so a forwarded header there is the client's
//! own and is never read. On the forwarded port the last value of each is
//! the balancer's: anything a client wrote comes before it. The port must
//! be reachable from the balancer only.
//!
//! The forwarded port serves the address form and the gateway's own routes.
//! A balancer never sends CONNECT or an absolute-form proxy request, so
//! those answer 400 there.

use std::net::{IpAddr, SocketAddr};

use hyper::header::HeaderMap;

/// The forwarded port's number. Unset: no second listener.
pub const SETTING: &str = "GATEWAY_FORWARDED_PORT";

/// Read the setting. A value that is not a port stops the boot, and so does
/// the main port's own number: one port cannot both trust and not trust.
pub fn port_from(value: Option<&str>, main_port: u16) -> Result<Option<u16>, String> {
    crate::port_setting::parse(SETTING, value, &[(main_port, "the gateway port")])
}

/// Which listener a connection was accepted on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Listener {
    /// The gateway port. Forwarded headers are the client's own.
    Main,
    /// [`SETTING`]. Forwarded headers are the balancer's.
    Forwarded,
    /// [`crate::internal_port::SETTING`]. The API's own calls: forwarded
    /// headers are never read, and only the gateway's routes are served.
    Internal,
}

impl Listener {
    /// The client's address: on the forwarded port the last
    /// `X-Forwarded-For` entry, else the connection's peer (already the
    /// PROXY header's address when that is required). An entry that is not
    /// an address falls back to the peer, never a guess.
    pub fn client_addr(self, headers: &HeaderMap, peer: SocketAddr) -> SocketAddr {
        if self != Listener::Forwarded {
            return peer;
        }
        match last_value(headers, "x-forwarded-for").and_then(|v| v.parse::<IpAddr>().ok()) {
            Some(ip) => SocketAddr::new(ip, 0),
            None => peer,
        }
    }

    /// Whether the client's own hop was TLS, ended by the balancer: on the
    /// forwarded port only, when the last `X-Forwarded-Proto` is `https`.
    pub fn client_hop_encrypted(self, headers: &HeaderMap) -> bool {
        self == Listener::Forwarded
            && last_value(headers, "x-forwarded-proto")
                .is_some_and(|v| v.eq_ignore_ascii_case("https"))
    }
}

/// The last comma-separated value across every line of a header: a client
/// cannot add a line after the balancer's own.
fn last_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all(name)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
        .rfind(|v| !v.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (name, value) in pairs {
            h.append(*name, HeaderValue::from_static(value));
        }
        h
    }

    #[test]
    fn the_main_port_never_reads_a_forwarded_header() {
        let peer: SocketAddr = "10.0.0.5:4000".parse().unwrap();
        let h = headers(&[
            ("x-forwarded-for", "198.51.100.9"),
            ("x-forwarded-proto", "https"),
        ]);
        assert_eq!(Listener::Main.client_addr(&h, peer), peer);
        assert!(!Listener::Main.client_hop_encrypted(&h));
    }

    #[test]
    fn the_internal_port_never_reads_a_forwarded_header() {
        let peer: SocketAddr = "10.0.0.5:4000".parse().unwrap();
        let h = headers(&[
            ("x-forwarded-for", "198.51.100.9"),
            ("x-forwarded-proto", "https"),
        ]);
        assert_eq!(Listener::Internal.client_addr(&h, peer), peer);
        assert!(!Listener::Internal.client_hop_encrypted(&h));
    }

    #[test]
    fn the_forwarded_port_reads_the_last_value_only() {
        let peer: SocketAddr = "10.0.0.5:4000".parse().unwrap();
        let h = headers(&[
            ("x-forwarded-for", "1.1.1.1, 203.0.113.7"),
            ("x-forwarded-for", "198.51.100.9"),
            ("x-forwarded-proto", "http, https"),
        ]);
        assert_eq!(
            Listener::Forwarded.client_addr(&h, peer).ip(),
            "198.51.100.9".parse::<IpAddr>().unwrap()
        );
        assert!(Listener::Forwarded.client_hop_encrypted(&h));

        let last_http = headers(&[("x-forwarded-proto", "https, http")]);
        assert!(!Listener::Forwarded.client_hop_encrypted(&last_http));
        assert!(!Listener::Forwarded.client_hop_encrypted(&HeaderMap::new()));
    }

    #[test]
    fn a_forwarded_entry_that_is_not_an_address_is_the_peer() {
        let peer: SocketAddr = "10.0.0.5:4000".parse().unwrap();
        let junk = headers(&[("x-forwarded-for", "1.1.1.1, nonsense")]);
        assert_eq!(Listener::Forwarded.client_addr(&junk, peer), peer);
        assert_eq!(
            Listener::Forwarded.client_addr(&HeaderMap::new(), peer),
            peer
        );
    }

    #[test]
    fn the_setting_is_a_port_other_than_the_main_one() {
        assert_eq!(port_from(None, 10255), Ok(None));
        assert_eq!(port_from(Some(" "), 10255), Ok(None));
        assert_eq!(port_from(Some("10257"), 10255), Ok(Some(10257)));
        assert!(port_from(Some("10255"), 10255).is_err());
        assert!(port_from(Some("0"), 10255).is_err());
        assert!(port_from(Some("http"), 10255).is_err());
        assert!(port_from(Some("70000"), 10255).is_err());
    }
}
