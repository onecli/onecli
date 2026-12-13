//! The one parse of a proxy request's target authority.
//!
//! Both proxy entry points (CONNECT and absolute-form HTTP) take the host
//! the rules judge and the host the gateway dials from this one value, so
//! the two cannot disagree. A raw authority string must never reach a dial:
//! URL parsers read `a:80@b` as userinfo `a:80` on host `b`, while a naive
//! split on ':' reads host `a`.

use axum::http::uri::Authority;

/// A proxy target as judged and dialed: a bare host plus the port.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxyTarget {
    /// `Authority::host()`: no userinfo, no port. An IPv6 literal keeps its
    /// brackets (`[::1]`).
    pub host: String,
    /// The explicit port, or the scheme default.
    pub port: u16,
    /// Whether the client named the port. Kept so the rebuilt authority
    /// matches what the client sent (`api.example.com`, not
    /// `api.example.com:443`), which the Host header and logs rely on.
    explicit_port: bool,
}

impl ProxyTarget {
    /// `host[:port]`, rebuilt from the parsed parts. This, never the raw
    /// authority, is what the gateway forwards to and dials.
    pub fn authority(&self) -> String {
        if self.explicit_port {
            format!("{}:{}", self.host, self.port)
        } else {
            self.host.clone()
        }
    }
}

/// Why a proxy target was refused. Carries nothing of the raw authority:
/// userinfo can be `user:password`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyTargetRefusal {
    /// The authority carries userinfo (`user@host`). RFC 9110 4.2.4: a
    /// sender must not generate userinfo in an http(s) URI.
    Userinfo,
    /// The authority names no host.
    EmptyHost,
}

/// Parse a proxy target. `default_port` applies when the client named none
/// (443 for CONNECT and https, 80 for http).
pub fn parse(authority: &Authority, default_port: u16) -> Result<ProxyTarget, ProxyTargetRefusal> {
    // '@' cannot appear in a host or a port, so anywhere in the authority it
    // marks userinfo. Checked on the raw string, not on a parsed field, so
    // no parser disagreement can let one through.
    if authority.as_str().contains('@') {
        return Err(ProxyTargetRefusal::Userinfo);
    }
    let host = authority.host();
    if host.is_empty() {
        return Err(ProxyTargetRefusal::EmptyHost);
    }
    let port = authority.port_u16();
    Ok(ProxyTarget {
        host: host.to_string(),
        port: port.unwrap_or(default_port),
        explicit_port: port.is_some(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn auth(raw: &str) -> Authority {
        raw.parse().expect("test authority parses")
    }

    mod parse {
        use super::*;

        #[test]
        fn takes_host_and_explicit_port() {
            let target = parse(&auth("api.example.com:8443"), 443).unwrap();
            assert_eq!(
                (target.host.as_str(), target.port),
                ("api.example.com", 8443)
            );
        }

        #[test]
        fn applies_the_default_port_when_none_is_named() {
            let target = parse(&auth("api.example.com"), 80).unwrap();
            assert_eq!(target.port, 80);
        }

        #[test]
        fn rebuilt_authority_keeps_an_explicit_port() {
            let target = parse(&auth("api.example.com:443"), 443).unwrap();
            assert_eq!(target.authority(), "api.example.com:443");
        }

        #[test]
        fn rebuilt_authority_omits_a_port_the_client_did_not_name() {
            let target = parse(&auth("api.example.com"), 443).unwrap();
            assert_eq!(target.authority(), "api.example.com");
        }

        #[test]
        fn refuses_userinfo_with_a_port_shaped_user() {
            assert_eq!(
                parse(&auth("api.example.com:80@evil.example"), 80),
                Err(ProxyTargetRefusal::Userinfo)
            );
        }

        #[test]
        fn refuses_userinfo_on_a_connect_shaped_authority() {
            assert_eq!(
                parse(&auth("api.example.com:443@evil.example:443"), 443),
                Err(ProxyTargetRefusal::Userinfo)
            );
        }

        #[test]
        fn refuses_user_and_password_userinfo() {
            assert_eq!(
                parse(&auth("user:pass@evil.example"), 443),
                Err(ProxyTargetRefusal::Userinfo)
            );
        }

        #[test]
        fn refuses_a_bare_at_sign() {
            assert_eq!(
                parse(&auth("@evil.example"), 443),
                Err(ProxyTargetRefusal::Userinfo)
            );
        }

        #[test]
        fn refuses_an_empty_host() {
            assert_eq!(
                parse(&auth(":443"), 443),
                Err(ProxyTargetRefusal::EmptyHost)
            );
        }

        #[test]
        fn percent_encoded_at_is_rejected_before_the_gateway_sees_it() {
            // The `http` authority parser refuses '%' in a host, so hyper
            // answers such a request itself and no parse here ever runs.
            assert!("api.example.com%40evil.example"
                .parse::<Authority>()
                .is_err());
        }

        #[test]
        fn keeps_ipv6_brackets_in_the_host() {
            // `strip_port` returned "[" here; the parsed host is the whole
            // bracketed literal, and the port is still recognised.
            let target = parse(&auth("[::1]:8443"), 443).unwrap();
            assert_eq!((target.host.as_str(), target.port), ("[::1]", 8443));
        }

        #[test]
        fn ipv6_without_a_port_takes_the_default() {
            let target = parse(&auth("[::1]"), 443).unwrap();
            assert_eq!((target.authority().as_str(), target.port), ("[::1]", 443));
        }
    }
}
