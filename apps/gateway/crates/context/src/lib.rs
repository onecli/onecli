//! Shared server context: the state handed to every request handler and the
//! per-tunnel proxy context.
//!
//! Lives outside the `gateway` server module so the build's hooks and the
//! control-plane routes can name these types without depending on the server
//! itself — the direction the crate DAG enforces.

pub mod auth;
pub mod credentials;
pub mod hooks;
pub mod origins;
pub mod refresh_gate;

use std::pin::Pin;
use std::sync::Arc;

use http_body_util::{Either, Full, StreamBody};
use hyper::body::{Bytes, Frame};
use tokio_rustls::TlsConnector;

use approval::ApprovalStore;
use ca::CertificateAuthority;
use cache::CacheStore;
use crypto::CryptoService;

pub use refresh_gate::RefreshGate;

/// Context for a proxied request, resolved at CONNECT time.
/// Wrapped in `Arc` and shared across all requests within a MITM session.
pub struct ProxyContext {
    /// The session's vault.
    pub workspace_id: Option<String>,
    pub organization_id: Option<String>,
    pub session_id: Option<String>,
    pub session_name: Option<String>,
    /// The proxy credential this session authenticated with. Present for
    /// every request an agent makes: both proxy handlers refuse untokened
    /// requests before building a context. Empty only in a context the
    /// gateway builds for a session it knows by id ([`Self::without_token`]),
    /// where nothing may resolve by it: an empty token is no session's.
    pub session_token: String,
    /// When the session's organization ends unless a person claims it, in
    /// milliseconds since the epoch (`db::SessionRow::unclaimed_until_ms`).
    /// `None` for every organization a person has.
    pub unclaimed_until_ms: Option<i64>,
}

impl ProxyContext {
    /// The context of a session the gateway itself acts for, known by its
    /// ids and not by a token: a kept call it sends once a person approved
    /// it, or one whose log row it closes. Such a call is resolved from the
    /// session's row, never from the token.
    #[must_use]
    pub fn without_token(
        organization_id: &str,
        workspace_id: &str,
        session_id: &str,
        session_name: &str,
        unclaimed_until_ms: Option<i64>,
    ) -> Self {
        Self {
            workspace_id: Some(workspace_id.to_string()),
            organization_id: Some(organization_id.to_string()),
            session_id: Some(session_id.to_string()),
            session_name: Some(session_name.to_string()),
            session_token: String::new(),
            unclaimed_until_ms,
        }
    }
}

/// Never prints the token, so a context one `?` away from a log line keeps
/// it out, as the session's and the key's rows do.
impl std::fmt::Debug for ProxyContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProxyContext")
            .field("workspace_id", &self.workspace_id)
            .field("organization_id", &self.organization_id)
            .field("session_id", &self.session_id)
            .field("session_name", &self.session_name)
            .field("session_token", &"<redacted>")
            .field("unclaimed_until_ms", &self.unclaimed_until_ms)
            .finish()
    }
}

/// Shared state for the gateway, passed to all request handlers.
#[derive(Clone)]
pub struct GatewayState {
    pub ca: Arc<CertificateAuthority>,
    /// Standard upstream client — validates TLS certificates.
    pub http_client: reqwest::Client,
    /// No-verify upstream client — skips TLS certificate validation.
    /// Selected for hosts matched by `skip_verify_hosts`.
    pub http_client_no_verify: reqwest::Client,
    /// Hostname patterns for which TLS certificate validation is skipped.
    /// Supports exact match (`internal.corp`) and wildcard prefix (`*.internal.corp`).
    /// Populated from `GATEWAY_SKIP_VERIFY_HOSTS` (comma-separated).
    pub skip_verify_hosts: Arc<Vec<String>>,
    /// Standard upstream connector for the WebSocket leg, which reqwest does
    /// not serve — validates TLS certificates.
    pub ws_connector: TlsConnector,
    /// No-verify WebSocket connector — skips TLS certificate validation.
    /// Selected for hosts matched by `skip_verify_hosts`, exactly as
    /// `http_client_no_verify` is.
    pub ws_connector_no_verify: TlsConnector,
    pub policy_engine: Arc<PolicyEngine>,
    pub cache: Arc<dyn CacheStore>,
    /// Manual approval store for held requests.
    pub approval_store: Arc<dyn ApprovalStore>,
    /// Tells every gateway process that a workspace's cache was flushed
    /// (`cache::flush`). A single gateway has none.
    pub flush_signal: Arc<dyn cache::flush::FlushSignal>,
}

/// Resolves CONNECT policy by querying the database directly via SQLx
/// and decrypting secrets in Rust.
pub struct PolicyEngine {
    pub pool: sqlx::PgPool,
    pub crypto: Arc<CryptoService>,
    /// The vaults' sources: reads the value of a secret whose
    /// `value_source` is a provider, and serves the internal source routes.
    pub sources: Arc<external_source::ExternalSourceService>,
    /// Serializes OAuth refreshes of one connection across every instance
    /// sharing the database, on its own small pool (see [`RefreshGate`]).
    pub refresh_gate: Arc<RefreshGate>,
    /// Checks hashed credentials: an agent's `oc_agent_` on the
    /// proxy, a moved old key on the browser routes. Built once at start
    /// from `CREDENTIAL_PEPPER_SECRET`. With no usable pepper it refuses
    /// every hashed credential.
    pub credentials: Arc<credentials::CredentialHasher>,
}

// ── Response stream aliases ─────────────────────────────────────────────

/// The streamed upstream response body, as the forward path re-frames it.
pub type BodyStream =
    Pin<Box<dyn futures_util::Stream<Item = Result<Frame<Bytes>, BodyError>> + Send>>;

/// Why a streamed body ended before its end. Its text reaches the log
/// only: the client sees a broken transfer.
#[derive(Debug)]
pub enum BodyError {
    /// The upstream's own failure.
    Upstream(reqwest::Error),
    /// The gateway cut it: its agent session ended or ran out.
    SessionOver,
    /// The gateway cut it: what started its agent session cannot use the
    /// vault now.
    SessionPaused,
}

impl std::fmt::Display for BodyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Upstream(error) => error.fmt(f),
            Self::SessionOver => f.write_str("the agent session is over; the response was cut"),
            Self::SessionPaused => f.write_str("the agent session is paused; the response was cut"),
        }
    }
}

impl std::error::Error for BodyError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Upstream(error) => Some(error),
            Self::SessionOver | Self::SessionPaused => None,
        }
    }
}

/// A forwarded response body: a buffered gateway-authored payload or the
/// upstream stream.
pub type ForwardResponseBody = Either<Full<Bytes>, StreamBody<BodyStream>>;

// ── Dashboard URL resolution ────────────────────────────────────────────

/// Where dashboard links point when nothing configures a public URL and
/// `ONECLI_APP_PORT` keeps its default. Right for a loopback install, wrong
/// for anyone reaching OneCLI on another address — which is why `main` warns
/// at startup rather than letting it pass silently.
pub const DASHBOARD_URL_FALLBACK: &str = "http://localhost:10254";

/// The configured public URL, or `None` when there isn't one.
///
/// Present-but-blank counts as absent: an `APP_URL=` line, or a compose
/// passthrough that resolved to nothing, must not read as configuration. Mirrors
/// `configuredAppUrl()` on the Node side so both halves agree on what "set"
/// means. Split out from [`dashboard_url`] so it is testable — that one caches
/// in a `OnceLock` and cannot be re-evaluated under a different environment.
fn normalize_app_url(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim().trim_end_matches('/');
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// How the dashboard URL was decided. Drives the startup warnings in `main`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum DashboardUrlSource {
    /// `ONECLI_EXTERNAL_URL`, the canonical var.
    Canonical,
    /// The legacy `APP_URL` alias, or `NEXT_PUBLIC_APP_URL` (kept working,
    /// forever).
    Alias,
    /// Nothing configured: `http://localhost` on `ONECLI_APP_PORT`
    /// ([`DASHBOARD_URL_FALLBACK`] on the default port).
    Fallback,
}

pub struct ResolvedDashboardUrl {
    pub url: String,
    pub source: DashboardUrlSource,
    /// The alias, when one disagreed with the canonical var and lost.
    pub alias_conflict: Option<AliasConflict>,
}

/// An alias that names another URL than `ONECLI_EXTERNAL_URL`.
#[derive(Debug, PartialEq, Eq)]
pub struct AliasConflict {
    /// `APP_URL` or `NEXT_PUBLIC_APP_URL`.
    pub var: &'static str,
    pub value: String,
}

/// The pure mirror of the Node resolver's dashboard origin:
/// `ONECLI_EXTERNAL_URL ?? APP_URL ?? NEXT_PUBLIC_APP_URL ??
/// http://localhost:<ONECLI_APP_PORT>`, the canonical var with its scheme
/// lowercased as the API spells it. The bind address never makes a URL.
/// Env-free so it is table-testable ([`dashboard_url`] caches in a `OnceLock`
/// and cannot be re-evaluated under a different environment).
fn resolve_dashboard_url(settings: &origins::OriginSettings) -> ResolvedDashboardUrl {
    let (alias_var, alias) = match normalize_app_url(settings.app_url.as_deref()) {
        Some(alias) => ("APP_URL", Some(alias)),
        None => (
            "NEXT_PUBLIC_APP_URL",
            normalize_app_url(settings.next_public_app_url.as_deref()),
        ),
    };
    if let Some(raw) = normalize_app_url(settings.external_url.as_deref()) {
        let url = origins::normalize_origin(&raw).unwrap_or(raw);
        let alias_conflict = alias
            .filter(|a| origins::normalize_origin(a).as_deref().unwrap_or(a) != url)
            .map(|value| AliasConflict {
                var: alias_var,
                value,
            });
        return ResolvedDashboardUrl {
            url,
            source: DashboardUrlSource::Canonical,
            alias_conflict,
        };
    }
    if let Some(url) = alias {
        return ResolvedDashboardUrl {
            url,
            source: DashboardUrlSource::Alias,
            alias_conflict: None,
        };
    }
    ResolvedDashboardUrl {
        url: format!(
            "http://localhost:{}",
            origins::app_port(settings.app_port.as_deref())
        ),
        source: DashboardUrlSource::Fallback,
        alias_conflict: None,
    }
}

/// The process-wide resolution, cached after first call — a post-first-read
/// env change is invisible by contract.
pub fn resolved_dashboard() -> &'static ResolvedDashboardUrl {
    static RESOLVED: std::sync::OnceLock<ResolvedDashboardUrl> = std::sync::OnceLock::new();
    RESOLVED.get_or_init(|| resolve_dashboard_url(&origins::OriginSettings::from_env()))
}

/// The OneCLI dashboard base URL. Cached after first call.
///
/// `main`'s startup warnings branch on [`resolved_dashboard`]'s source
/// directly — derived from the same cached resolution as this value, so the
/// warning always describes the URL actually in use and cannot drift from it
/// if the env changes after the cache is populated.
pub fn dashboard_url() -> &'static str {
    &resolved_dashboard().url
}

/// The short dashboard link for a vault: `/v/<vault id>` with `query`
/// (`"?add=github"`, or empty). The dashboard finds the organization and
/// forwards. Without a vault it is the dashboard itself.
pub fn vault_link(base: &str, vault_id: Option<&str>, query: &str) -> String {
    match vault_id {
        Some(id) => format!("{base}/v/{id}{query}"),
        None => base.to_string(),
    }
}

// ── Tests ───────────────────────────────────────────────────────────────

impl PolicyEngine {
    /// Test-only engine whose pool is lazy and never connects -
    /// resolution tests that stay on cache-hit paths need no Postgres, and
    /// one that does reach for it finds the database down at once.
    /// Not `#[cfg(test)]`: a dependency's test cfg is invisible to a
    /// dependent's test build. Hidden instead - test support, not API.
    #[doc(hidden)]
    pub fn test_stub() -> Self {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(std::time::Duration::from_millis(50))
            .connect_lazy("postgres://unused:unused@127.0.0.1:9/unused")
            .expect("lazy pool");
        Self::test_with_pool(pool, refresh_gate::REFRESH_LOCK_WAIT)
    }

    /// Test-only engine over a real pool: one call per simulated gateway
    /// instance, each with its own refresh pool (`lock_wait` bounds the
    /// cross-instance lock, short in tests that observe the timeout). Hidden
    /// for the same reason as [`PolicyEngine::test_stub`].
    #[doc(hidden)]
    pub fn test_with_pool(pool: sqlx::PgPool, lock_wait: std::time::Duration) -> Self {
        use crypto::CryptoService;
        use external_source::bitwarden::{BitwardenConfig, BitwardenSourceProvider};
        use external_source::onepassword::OnePasswordSourceProvider;
        use external_source::ExternalSourceService;

        let crypto = Arc::new(
            CryptoService::from_base64_key("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
                .expect("test key"),
        );
        let sources = Arc::new(ExternalSourceService::new(
            vec![
                Arc::new(OnePasswordSourceProvider::new(
                    pool.clone(),
                    Arc::clone(&crypto),
                )),
                Arc::new(BitwardenSourceProvider::new(
                    // Never dialed by a test that does not pair.
                    BitwardenConfig {
                        proxy_url: "ws://127.0.0.1:9".into(),
                    },
                    pool.clone(),
                    Arc::clone(&crypto),
                )),
            ],
            pool.clone(),
        ));
        let refresh_pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(4)
            .connect_lazy_with((*pool.connect_options()).clone());
        PolicyEngine {
            pool,
            crypto,
            sources,
            refresh_gate: Arc::new(RefreshGate::with_pool(refresh_pool, lock_wait)),
            // No pepper: a test that checks hashed credentials sets its own.
            credentials: Arc::new(credentials::CredentialHasher::disabled()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_proxy_context_never_prints_its_token() {
        let ctx = super::ProxyContext {
            workspace_id: Some("v1".into()),
            organization_id: Some("o1".into()),
            session_id: Some("s1".into()),
            session_name: None,
            session_token: "oc_agent_aaaaaaaaaaaa_the-secret-part".into(),
            unclaimed_until_ms: None,
        };
        let shown = format!("{ctx:?}");
        assert!(!shown.contains("the-secret-part"), "{shown}");
        assert!(
            shown.contains("<redacted>") && shown.contains("s1"),
            "{shown}"
        );
    }

    #[test]
    fn normalize_app_url_treats_blank_as_unset() {
        assert_eq!(normalize_app_url(None), None);
        assert_eq!(normalize_app_url(Some("")), None);
        assert_eq!(normalize_app_url(Some("   ")), None);
        assert_eq!(normalize_app_url(Some("\t\n")), None);
        // A lone slash trims to nothing; it is not a URL.
        assert_eq!(normalize_app_url(Some("/")), None);
    }

    #[test]
    fn normalize_app_url_trims_whitespace_and_trailing_slashes() {
        assert_eq!(
            normalize_app_url(Some("  https://onecli.example.com//  ")),
            Some("https://onecli.example.com".to_string())
        );
        assert_eq!(
            normalize_app_url(Some("http://172.17.0.1:10254")),
            Some("http://172.17.0.1:10254".to_string())
        );
    }

    fn settings(external: Option<&str>, app_url: Option<&str>) -> origins::OriginSettings {
        origins::OriginSettings {
            external_url: external.map(String::from),
            app_url: app_url.map(String::from),
            ..Default::default()
        }
    }

    #[test]
    fn resolve_dashboard_url_keeps_the_alias_working() {
        let r = resolve_dashboard_url(&settings(None, Some("http://172.17.0.1:10254")));
        assert_eq!(r.url, "http://172.17.0.1:10254");
        assert_eq!(r.source, DashboardUrlSource::Alias);
    }

    #[test]
    fn resolve_dashboard_url_reads_the_second_alias_as_the_api_does() {
        let r = resolve_dashboard_url(&origins::OriginSettings {
            next_public_app_url: Some("http://192.0.2.10:10254/".into()),
            ..Default::default()
        });
        assert_eq!(r.url, "http://192.0.2.10:10254");
        assert_eq!(r.source, DashboardUrlSource::Alias);
    }

    #[test]
    fn resolve_dashboard_url_prefers_the_canonical_var() {
        let r = resolve_dashboard_url(&settings(
            Some("http://canonical.example:10254"),
            Some("http://alias.example:10254"),
        ));
        assert_eq!(r.url, "http://canonical.example:10254");
        assert_eq!(r.source, DashboardUrlSource::Canonical);
        assert_eq!(
            r.alias_conflict,
            Some(AliasConflict {
                var: "APP_URL",
                value: "http://alias.example:10254".into()
            })
        );
        // The warning names the alias that was read.
        let r = resolve_dashboard_url(&origins::OriginSettings {
            external_url: Some("http://canonical.example:10254".into()),
            next_public_app_url: Some("http://alias.example:10254".into()),
            ..Default::default()
        });
        assert_eq!(r.alias_conflict.map(|c| c.var), Some("NEXT_PUBLIC_APP_URL"));
    }

    #[test]
    fn resolve_dashboard_url_reports_no_conflict_when_alias_agrees() {
        let r = resolve_dashboard_url(&settings(
            Some("http://same.example:10254"),
            Some("HTTP://same.example:10254/"),
        ));
        assert_eq!(r.source, DashboardUrlSource::Canonical);
        assert_eq!(r.alias_conflict, None);
    }

    /// The API lowercases the canonical URL's scheme, and a browser sends
    /// it lowercased: the gateway spells the dashboard origin the same way.
    #[test]
    fn resolve_dashboard_url_lowercases_the_canonical_scheme() {
        let r = resolve_dashboard_url(&settings(Some("HTTPS://onecli.example.com/"), None));
        assert_eq!(r.url, "https://onecli.example.com");
    }

    #[test]
    fn resolve_dashboard_url_treats_blank_heads_as_unset() {
        let r = resolve_dashboard_url(&settings(Some("  "), Some("")));
        assert_eq!(r.url, DASHBOARD_URL_FALLBACK);
        assert_eq!(r.source, DashboardUrlSource::Fallback);
    }

    #[test]
    fn resolve_dashboard_url_falls_back_to_the_configured_app_port() {
        assert_eq!(
            format!("http://localhost:{}", origins::DEFAULT_APP_PORT),
            DASHBOARD_URL_FALLBACK
        );
        for (port, url) in [
            ("8080", "http://localhost:8080"),
            (" 8080 ", "http://localhost:8080"),
            // Not a port: the default, as the API's `portOrDefault` answers.
            ("0", DASHBOARD_URL_FALLBACK),
            ("70000", DASHBOARD_URL_FALLBACK),
            ("80a", DASHBOARD_URL_FALLBACK),
            ("", DASHBOARD_URL_FALLBACK),
        ] {
            let r = resolve_dashboard_url(&origins::OriginSettings {
                app_port: Some(port.into()),
                ..Default::default()
            });
            assert_eq!(r.url, url, "ONECLI_APP_PORT={port:?}");
        }
    }
}
