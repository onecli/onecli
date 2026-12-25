//! Remote MCP servers connected from their URL.
//!
//! Every other app is in the registry with its hosts. A remote MCP server is
//! not: a person pastes its URL, so the host and path a connection serves are
//! the connection's own. Two copies of that URL exist:
//!
//! - `mcp_server_url` in the sealed credential. The authority: the path and
//!   host the token is injected on are read from it and from nowhere else.
//! - `mcp_server_url` in the connection's plain `metadata`. It only picks
//!   which connections are worth opening for a request. A changed copy can
//!   stop a connection from serving, never point its token elsewhere.

use inject::Injection;

use crate::{HostPattern, HostRule};

/// The provider id every remote MCP connection has.
pub const REMOTE_MCP_PROVIDER: &str = "remote-mcp";

/// The reserved host of the provider's registry entry. `.invalid` never
/// resolves, so no request goes there: the entry gives the provider its name
/// and strategy, and the hosts come from each connection.
pub(crate) const REMOTE_MCP_POLICY_HOST: &str = "remote-mcp.onecli.invalid";

/// The key both copies of the server's URL are stored under.
pub const SERVER_URL_KEY: &str = "mcp_server_url";

pub(crate) static REMOTE_MCP_HOST_RULES: &[HostRule] = &[HostRule {
    pattern: HostPattern::Exact(REMOTE_MCP_POLICY_HOST),
    path_prefix: None,
    strategy: crate::AuthStrategy::Bearer,
    intercept: false,
    credential_host_field: None,
}];

/// Whether `provider` is a remote MCP server.
#[must_use]
pub fn is_remote_mcp(provider: &str) -> bool {
    provider == REMOTE_MCP_PROVIDER
}

/// The one port a remote MCP server is on: its URL names none.
pub const SERVER_PORT: u16 = 443;

/// Drop the remote MCP connections from `connections` for a request to
/// another port than the server's. The gateway resolves by host name, and a
/// built-in app's hosts are its provider's own on every port. A remote MCP
/// server's host is whatever a person pasted: another port there is another
/// service, and the token is not for it.
pub fn drop_off_port<T>(connections: &mut Vec<T>, port: u16, provider: impl Fn(&T) -> &str) {
    if port != SERVER_PORT {
        connections.retain(|connection| !is_remote_mcp(provider(connection)));
    }
}

/// The host and path one connection's token may go to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServer {
    host: String,
    /// Settled, without a trailing slash. Empty for a server at the root.
    path: String,
}

impl McpServer {
    /// Read a server URL. `None` unless it is a plain `https://` URL on the
    /// default port with a DNS host name: no user info, query or fragment, and
    /// no `*` in the path, which a path pattern would read as a wildcard.
    #[must_use]
    pub fn parse(url: &str) -> Option<Self> {
        let url = reqwest::Url::parse(url).ok()?;
        let plain = url.scheme() == "https"
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none();
        let host = url.host_str()?.to_ascii_lowercase();
        if !plain || !crate::is_bare_hostname(&host) {
            return None;
        }
        let path = inject::settled_path::settled(url.path());
        let path = path.trim_end_matches('/');
        if path.contains('*') {
            return None;
        }
        Some(Self {
            host,
            path: path.to_string(),
        })
    }

    /// The server of a connection's credential or metadata.
    #[must_use]
    pub fn of(stored: &serde_json::Value) -> Option<Self> {
        Self::parse(stored.get(SERVER_URL_KEY)?.as_str()?)
    }

    /// Whether the server is on `hostname` (without a port).
    #[must_use]
    pub fn on_host(&self, hostname: &str) -> bool {
        self.host.eq_ignore_ascii_case(hostname)
    }

    /// Whether a request to `hostname` + `path` is one to this server: its
    /// own path or one below it, never a sibling (`/mcpx` for `/mcp`).
    #[must_use]
    pub fn serves(&self, hostname: &str, path: &str) -> bool {
        self.on_host(hostname) && inject::path_matches(path, &self.path_pattern())
    }

    /// The injection rule pattern for [`Self::serves`]'s paths.
    #[must_use]
    pub fn path_pattern(&self) -> String {
        if self.path.is_empty() {
            "*".to_string()
        } else {
            format!("{}/*", self.path)
        }
    }

    /// The rule that puts `token` on this server's requests, or `None` when
    /// `hostname` is not the server's.
    #[must_use]
    pub fn injection_rule(&self, hostname: &str, token: &str) -> Option<(String, Vec<Injection>)> {
        self.on_host(hostname).then(|| {
            (
                self.path_pattern(),
                vec![Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: format!("Bearer {token}").into(),
                }],
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn another_port_of_the_host_has_no_remote_mcp_connection() {
        let all = || vec!["github", REMOTE_MCP_PROVIDER, "notion"];
        let mut on_default = all();
        drop_off_port(&mut on_default, 443, |provider| provider);
        assert_eq!(on_default, all());
        for port in [80, 8443, 0] {
            let mut elsewhere = all();
            drop_off_port(&mut elsewhere, port, |provider| provider);
            assert_eq!(elsewhere, vec!["github", "notion"], "{port}");
        }
    }

    fn server(url: &str) -> McpServer {
        McpServer::parse(url).expect("a server URL")
    }

    #[test]
    fn serves_its_path_and_below_and_nothing_else() {
        let mcp = server("https://shop.example.com/api/mcp");
        for path in ["/api/mcp", "/api/mcp?x=1", "/api/mcp/", "/api/mcp/sse"] {
            assert!(mcp.serves("shop.example.com", path), "{path}");
        }
        for path in [
            "/",
            "/api",
            "/api/mcpx",
            "/api/mcp-admin",
            "/api/MCP",
            "/x/api/mcp",
        ] {
            assert!(!mcp.serves("shop.example.com", path), "{path}");
        }
        for host in [
            "api.shop.example.com",
            "shop.example.com.evil.example",
            "evilshop.example.com",
        ] {
            assert!(!mcp.serves(host, "/api/mcp"), "{host}");
            assert!(mcp.injection_rule(host, "t").is_none(), "{host}");
        }
    }

    #[test]
    fn a_server_at_the_root_serves_its_whole_host() {
        for url in ["https://mcp.example.com", "https://mcp.example.com/"] {
            let mcp = server(url);
            assert!(mcp.serves("MCP.example.com", "/anything"));
            assert!(!mcp.serves("example.com", "/anything"));
        }
    }

    #[test]
    fn a_trailing_slash_does_not_change_the_server() {
        assert_eq!(
            server("https://mcp.example.com/mcp/"),
            server("https://MCP.example.com/mcp")
        );
    }

    #[test]
    fn refuses_what_is_not_a_plain_https_server() {
        for url in [
            "http://mcp.example.com/mcp",
            "https://mcp.example.com:8443/mcp",
            "https://user@mcp.example.com/mcp",
            "https://user:pw@mcp.example.com/mcp",
            "https://mcp.example.com/mcp?tenant=1",
            "https://mcp.example.com/mcp#x",
            "https://mcp.example.com/*",
            "https://mcp.example.com/a/*/mcp",
            "https://[::1]/mcp",
            "mcp.example.com/mcp",
            "",
        ] {
            assert_eq!(McpServer::parse(url), None, "{url}");
        }
    }

    #[test]
    fn the_injected_pattern_is_the_served_one() {
        let (pattern, injections) = server("https://mcp.example.com/mcp")
            .injection_rule("mcp.example.com", "tok")
            .expect("a rule");
        assert_eq!(pattern, "/mcp/*");
        assert!(inject::path_matches("/mcp", &pattern));
        assert!(!inject::path_matches("/mcpx", &pattern));
        assert_eq!(injections.len(), 1);
    }

    /// The registry entry is a name only: no request can reach its host, and
    /// it never makes the provider serve one.
    #[test]
    fn the_registry_entry_serves_no_real_host() {
        assert!(crate::needs_access_token(REMOTE_MCP_PROVIDER));
        assert!(crate::providers_for_host("mcp.example.com").is_empty());
        assert!(!crate::provider_matches_host_and_path(
            REMOTE_MCP_PROVIDER,
            "mcp.example.com",
            "/mcp"
        ));
    }
}
