//! TLS on the shared port: a ClientHello is sorted by what it asks for
//! before a certificate is picked.
//!
//! Without a public certificate (no `GATEWAY_TLS_CERT_FILE`), a TLS
//! handshake on this port is a PostgreSQL client's, exactly as before.
//! With one:
//!
//! - ALPN `postgresql` is a database client (libpq sends it with
//!   `sslnegotiation=direct`, and requires it). It gets the public pair
//!   when it names a host that pair covers, else the OneCLI CA's own
//!   database leaf, so a client set up before keeps working.
//! - Anything else (ALPN `http/1.1`, `h2` with `http/1.1`, or none) is an
//!   agent's TLS hop to the proxy. It gets the public pair and speaks HTTP
//!   inside, the same handlers as on plain. A direct TLS database client
//!   with no ALPN goes here too, and fails its login.
//!
//! The ClientHello read has the same deadline as the first byte.

use std::sync::Arc;
use std::time::Duration;

use rustls::server::ClientHello;
use rustls::ServerConfig;

/// Where a ClientHello goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lane {
    /// The database door, with the public pair (the client named a host
    /// the pair covers).
    PostgresPublic,
    /// The database door, with the OneCLI CA's own leaf.
    PostgresOwn,
    /// The HTTP proxy over TLS, with the public pair.
    Proxy,
}

/// The ALPN id a database client sends.
const POSTGRES_ALPN: &[u8] = b"postgresql";

/// How long a client may take to send its whole ClientHello.
pub const CLIENT_HELLO_TIMEOUT: Duration = Duration::from_secs(10);

/// Sort a ClientHello, given its SNI and offered ALPN ids, and whether the
/// public pair covers a name.
pub fn sort<'a>(
    server_name: Option<&str>,
    mut alpn: impl Iterator<Item = &'a [u8]>,
    covers: impl Fn(&str) -> bool,
) -> Lane {
    if alpn.any(|id| id == POSTGRES_ALPN) {
        if server_name.is_some_and(covers) {
            Lane::PostgresPublic
        } else {
            Lane::PostgresOwn
        }
    } else {
        Lane::Proxy
    }
}

/// Sort a ClientHello as received.
pub fn sort_hello(hello: &ClientHello<'_>, covers: impl Fn(&str) -> bool) -> Lane {
    sort(
        hello.server_name(),
        hello.alpn().into_iter().flatten(),
        covers,
    )
}

/// The server configs the hop picks between, built once.
pub struct Configs {
    pub public: Arc<ca::public::PublicCert>,
    /// The public pair, ALPN `http/1.1`.
    pub proxy: Arc<ServerConfig>,
    /// The public pair, ALPN `postgresql`.
    pub postgres_public: Arc<ServerConfig>,
}

impl Configs {
    pub fn new(public: Arc<ca::public::PublicCert>) -> Self {
        Self {
            proxy: public.server_config(ca::AppProtocol::Http1),
            postgres_public: public.server_config(ca::AppProtocol::Postgres),
            public,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GATEWAY: &str = "gateway.example.test";

    fn lane(sni: Option<&str>, alpn: &[&[u8]]) -> Lane {
        sort(sni, alpn.iter().copied(), |name| {
            name.eq_ignore_ascii_case(GATEWAY)
        })
    }

    #[test]
    fn postgresql_alpn_is_the_database_door() {
        assert_eq!(lane(Some(GATEWAY), &[b"postgresql"]), Lane::PostgresPublic);
        assert_eq!(lane(None, &[b"postgresql"]), Lane::PostgresOwn);
        assert_eq!(
            lane(Some("postgres.gateway.onecli"), &[b"postgresql"]),
            Lane::PostgresOwn
        );
        assert_eq!(
            lane(Some("other.example.test"), &[b"postgresql"]),
            Lane::PostgresOwn
        );
        // Offered among others, still the database.
        assert_eq!(
            lane(Some(GATEWAY), &[b"http/1.1", b"postgresql"]),
            Lane::PostgresPublic
        );
    }

    #[test]
    fn anything_else_is_the_proxy() {
        assert_eq!(lane(Some(GATEWAY), &[b"http/1.1"]), Lane::Proxy);
        assert_eq!(lane(Some(GATEWAY), &[b"h2", b"http/1.1"]), Lane::Proxy);
        assert_eq!(lane(Some(GATEWAY), &[]), Lane::Proxy);
        assert_eq!(lane(None, &[]), Lane::Proxy);
        assert_eq!(
            lane(Some("other.example.test"), &[b"http/1.1"]),
            Lane::Proxy
        );
        // Near misses of the database id are not it.
        assert_eq!(lane(Some(GATEWAY), &[b"postgres"]), Lane::Proxy);
        assert_eq!(lane(Some(GATEWAY), &[b"POSTGRESQL"]), Lane::Proxy);
    }
}
