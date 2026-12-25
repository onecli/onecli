//! App connection provider registry.
//!
//! Maps hostnames to OAuth providers and defines per-host injection rules.
//! Each provider can have multiple host rules with different auth patterns
//! (e.g., GitHub REST API uses Bearer auth, but git HTTPS uses Basic auth).

use base64::Engine;

use common::util::parse_jwt_exp;
use inject::Injection;

mod github;
pub use github::{github_target, GitHubTarget, GITHUB_APP_PROVIDER, GITHUB_PROVIDER};

// ── Host rule ──────────────────────────────────────────────────────────

/// Auth injection strategy for a specific host.
#[derive(Debug, Clone, Copy)]
pub enum AuthStrategy {
    /// `Authorization: Bearer {token}`
    Bearer,
    /// `Authorization: Basic base64("x-access-token:{token}")`
    BasicXAccessToken,
    /// `Authorization: Basic base64("x-token-auth:{token}")` — Bitbucket
    /// Cloud's git-over-HTTPS form for an OAuth access token.
    BasicXTokenAuth,
    /// `Authorization: Zoho-oauthtoken {token}` — Zoho's OAuth header scheme.
    ZohoOauthtoken,
    /// `Authorization: Token token={token}` — PagerDuty's REST API key scheme.
    PagerDutyToken,
    /// `Authorization: Basic base64({token})`, where the stored token is
    /// already the `username:password` pair (Twilio's `KeySid:KeySecret`).
    BasicCredentials,
    /// No `Authorization` header — auth injected via `credential_headers` only.
    None,
}

/// Provider-specific request transformation applied after header injection,
/// before forwarding. Used for auth schemes that require signing the full
/// request (headers + body) rather than injecting a static token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestFinalizer {
    /// AWS Signature Version 4 — signs the request with IAM credentials.
    AwsSigV4,
    /// AWS STS AssumeRole — resolves temporary credentials, then signs with SigV4.
    AwsAssumeRole,
}

/// Body transformation applied to specific requests after header injection.
/// The handler internally decides whether to act based on host, method, and path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BodyTransform {
    /// Inject session identity trailer into GitHub commit messages.
    GitHubCommitTrailer,
}

/// How a host rule matches incoming hostnames.
#[derive(Debug, Clone, Copy)]
pub enum HostPattern {
    /// Match the hostname exactly (e.g., `"api.github.com"`).
    Exact(&'static str),
    /// Match any hostname ending with the suffix, strictly longer than the suffix
    /// (e.g., `"-aiplatform.googleapis.com"` matches `"us-central1-aiplatform.googleapis.com"`).
    Suffix(&'static str),
    /// The hosts the connection itself declares, under
    /// [`DECLARED_HOSTS_KEY`] in its credentials and metadata (a custom OAuth
    /// app). Matches no hostname statically: the gateway selects such a
    /// connection only for a host it declares ([`declares_host`]), so the rule
    /// is invisible to every host-only lookup (guidance, policy, finalizers).
    Declared,
}

/// A host pattern and its injection strategy for an app provider.
pub struct HostRule {
    pub pattern: HostPattern,
    /// Optional path prefix to scope this rule (e.g., `"/calendar/"` for Google Calendar).
    /// When set, only requests whose path starts with this prefix match this provider.
    /// When `None`, all paths on the host match (used for providers with dedicated subdomains).
    pub path_prefix: Option<&'static str>,
    pub strategy: AuthStrategy,
    /// When true, matching requests return a synthetic OAuth token response with
    /// the cached access token instead of being forwarded upstream. Used for
    /// credential stub flows where the SDK tries to refresh dummy credentials.
    pub intercept: bool,
    /// For suffix-pattern rules covering per-tenant hosts (e.g. `*.jfrog.io`),
    /// the credential JSON field holding the connection's stored host.
    /// Injection proceeds ONLY when the request host equals the stored value,
    /// preventing token leakage to other tenants on the same suffix.
    pub credential_host_field: Option<&'static str>,
}

impl HostPattern {
    pub fn matches(&self, hostname: &str) -> bool {
        match self {
            Self::Exact(host) => *host == hostname,
            Self::Suffix(suffix) => hostname.ends_with(suffix) && hostname.len() > suffix.len(),
            Self::Declared => false,
        }
    }
}

fn host_rule_matches(rule: &HostRule, hostname: &str) -> bool {
    rule.pattern.matches(hostname)
}

/// Body format for token refresh requests.
#[derive(Debug, Clone, Copy)]
pub enum TokenBodyFormat {
    /// `application/x-www-form-urlencoded` (OAuth 2.0 default, used by Google).
    Form,
    /// `application/json` (required by Atlassian).
    Json,
}

/// How client credentials are sent during token refresh.
#[derive(Debug, Clone, Copy)]
pub enum ClientCredentialMethod {
    /// Include `client_id` and `client_secret` in the request body (default).
    Body,
    /// Send `Authorization: Basic base64(client_id:client_secret)` header (Notion).
    BasicAuth,
}

/// A token endpoint on each account's own host, for providers that serve
/// every customer from `<label>.<zone>` (Zendesk). The URL is built only from
/// a stored host that is exactly ONE DNS label under the fixed `zone`, so a
/// database value can name which account but never which domain: the
/// client secret and refresh token can only ever reach `*.<zone>`.
#[derive(Debug, Clone, Copy)]
pub struct TenantTokenUrl {
    /// The credential field holding the connection's host
    /// (`acme.zendesk.com`).
    pub host_field: &'static str,
    /// The provider's zone, leading dot included (`.zendesk.com`).
    pub zone: &'static str,
    /// The endpoint path on that host (`/oauth/tokens`).
    pub path: &'static str,
}

impl TenantTokenUrl {
    /// `https://<label><zone><path>` for a stored host that is one valid
    /// label under the zone, case-insensitively; `None` for anything else
    /// (another domain, a nested name, a port, a path, an empty label).
    #[must_use]
    pub fn url_for(&self, host: &str) -> Option<String> {
        let host = host.trim().to_ascii_lowercase();
        let label = host.strip_suffix(self.zone)?;
        let valid = !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        valid.then(|| format!("https://{label}{}{}", self.zone, self.path))
    }
}

/// A refresh destination controlled by the provider, or, for a custom OAuth
/// app, by the admin who configured it: never an arbitrary URL a request or
/// an agent can choose. Tenant and declared endpoints have no fixed fallback.
#[derive(Debug, Clone, Copy)]
pub enum TokenEndpoint {
    Fixed {
        url: &'static str,
        /// Only these exact static URLs may override `url` via a stored
        /// `token_endpoint` (Salesforce production versus sandbox).
        alternates: &'static [&'static str],
    },
    Tenant(TenantTokenUrl),
    /// The token URL of an admin-configured custom OAuth app, which the API
    /// validated and wrote into the connection's encrypted credentials under
    /// `url_field` at connect time. Used only as a public `https` URL with no
    /// credentials, port or fragment ([`declared_token_url`]).
    Declared {
        url_field: &'static str,
    },
}

impl TokenEndpoint {
    /// Whether the endpoint is per connection (tenant or declared) rather
    /// than the provider's own: such a request never follows a redirect, and
    /// its errors never echo the transport's text, which names the host.
    fn per_connection(&self) -> bool {
        matches!(self, Self::Tenant(_) | Self::Declared { .. })
    }
}

/// A declared token URL as sent: `https`, a public DNS name (at least two
/// labels, an alphabetic top label, never an IP literal or `localhost`), no
/// userinfo, port or fragment. `None` for anything else.
#[must_use]
pub fn declared_token_url(raw: &str) -> Option<String> {
    let url = reqwest::Url::parse(raw.trim()).ok()?;
    let host = url.host_str()?;
    let valid = url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.fragment().is_none()
        && is_public_hostname(host);
    valid.then(|| url.to_string())
}

/// A bare hostname with at least two labels whose last label starts with a
/// letter: never an IP literal, `localhost` or another single-label name.
fn is_public_hostname(host: &str) -> bool {
    is_bare_hostname(host)
        && host
            .rsplit_once('.')
            .is_some_and(|(_, tld)| tld.starts_with(|c: char| c.is_ascii_alphabetic()))
}

/// Lifetimes requested on every renewal, in seconds. Some older OAuth clients
/// otherwise issue non-expiring tokens even after an expiring initial grant.
#[derive(Debug, Clone, Copy)]
pub struct TokenLifetimes {
    pub access_secs: i64,
    pub refresh_secs: i64,
}

/// Configuration for refreshing expired OAuth tokens.
pub struct RefreshConfig {
    pub endpoint: TokenEndpoint,
    /// `None` preserves the provider's default request and response handling.
    pub requested_lifetimes: Option<TokenLifetimes>,
    /// Env var for the OAuth client ID.
    pub client_id_env: &'static str,
    /// Env var for the OAuth client secret.
    pub client_secret_env: &'static str,
    /// Body format for token requests.
    pub body_format: TokenBodyFormat,
    /// How client credentials are sent (body vs Basic auth header).
    pub client_auth: ClientCredentialMethod,
    /// Upper bound on how long a refreshed access token is trusted, in
    /// seconds, whatever lifetime the token endpoint reports (or the
    /// one-hour default when it reports none). For providers whose tokens can
    /// die before that (Salesforce ends them with the org's session timeout,
    /// as short as 15 minutes), so the expiry-driven refresh renews them
    /// first. `None` trusts the report.
    pub max_lifetime_secs: Option<i64>,
    /// `errorCode`s in a 401 body that mean the provider refused the ACCESS
    /// token it was sent (expired, or ended early), so a refresh may fix it.
    /// Matched against a JSON body that is an object or an array of objects
    /// with an `errorCode` field (Salesforce's REST error shape). Empty = the
    /// gateway never refreshes on a refusal for this provider. A provider
    /// that opts in must carry its whole credential in one `Authorization:
    /// Bearer` header (`proxy::stale_token` resends with only that replaced).
    pub stale_token_error_codes: &'static [&'static str],
}

impl RefreshConfig {
    /// Resolve a statically allowlisted endpoint, build a tenant endpoint
    /// from a validated stored host, or read a validated declared URL. An
    /// invalid tenant host or declared URL returns `None`, never a fallback
    /// that would receive another account's credentials.
    #[must_use]
    pub fn endpoint_for_connection(&self, creds: &serde_json::Value) -> Option<String> {
        match self.endpoint {
            TokenEndpoint::Tenant(tenant) => {
                let host = creds.get(tenant.host_field).and_then(|v| v.as_str())?;
                tenant.url_for(host)
            }
            TokenEndpoint::Declared { url_field } => {
                declared_token_url(creds.get(url_field).and_then(|v| v.as_str())?)
            }
            TokenEndpoint::Fixed { url, alternates } => Some(
                creds
                    .get("token_endpoint")
                    .and_then(serde_json::Value::as_str)
                    .and_then(|stored| alternates.iter().find(|alt| **alt == stored))
                    .copied()
                    .unwrap_or(url)
                    .to_string(),
            ),
        }
    }

    /// The lifetime to trust for a token the provider says lives `reported`
    /// seconds: never longer than `max_lifetime_secs`.
    #[must_use]
    pub fn trusted_lifetime(&self, reported: i64) -> i64 {
        match self.max_lifetime_secs {
            Some(max) => reported.min(max),
            None => reported,
        }
    }

    /// Whether a 401 body says the access token itself was refused (a refresh
    /// may fix it), per `stale_token_error_codes`. Anything unparseable, or
    /// any other error, is not.
    #[must_use]
    pub fn is_stale_token_error(&self, body: &[u8]) -> bool {
        if self.stale_token_error_codes.is_empty() {
            return false;
        }
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
            return false;
        };
        let code_matches = |item: &serde_json::Value| {
            item.get("errorCode")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|code| self.stale_token_error_codes.contains(&code))
        };
        match &value {
            serde_json::Value::Array(items) => items.iter().any(code_matches),
            serde_json::Value::Object(_) => code_matches(&value),
            _ => false,
        }
    }
}

/// Refresh config for a custom OAuth app: the standard RFC 6749 refresh at
/// the token URL the connection was issued by, client pair in a form body.
/// BYO OAuth app only, so the env vars exist purely for the shared signature.
/// A rotated refresh token (Box issues single-use ones) replaces the stored
/// one; `invalid_grant` asks the user to reconnect.
static CUSTOM_OAUTH_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Declared {
        url_field: "token_url",
    },
    requested_lifetimes: None,
    client_id_env: "CUSTOM_OAUTH_CLIENT_ID",
    client_secret_env: "CUSTOM_OAUTH_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    // The bound the sign-in holds a reported lifetime to: one year.
    max_lifetime_secs: Some(365 * 24 * 60 * 60),
    stale_token_error_codes: &[],
};

/// Salesforce's lifetime cap for a refreshed token. Matches the API's
/// `ASSUMED_TOKEN_LIFETIME_SECONDS` for a freshly connected one (10 minutes,
/// under the shortest session timeout an org admin can set).
const SALESFORCE_MAX_TOKEN_LIFETIME_SECS: i64 = 10 * 60;

/// Maps a credential JSON field to an HTTP header injected on every request.
/// Used for providers that need custom headers (e.g., Datadog's DD-API-KEY).
pub struct CredentialHeader {
    pub credential_field: &'static str,
    pub header_name: &'static str,
}

/// Maps a credential JSON field to a URL query parameter injected on every request.
/// Used for providers that authenticate via query params (e.g., Trello's `?key=...&token=...`).
pub struct CredentialParam {
    pub credential_field: &'static str,
    pub param_name: &'static str,
}

/// Rewrites the upstream host based on a credential field.
/// Used for providers with regional endpoints (e.g., Datadog us5 → api.us5.datadoghq.com).
/// The template receives (field_value, original_host) and returns `None` to skip rewriting.
pub struct HostRewrite {
    pub credential_field: &'static str,
    pub template: fn(&str, &str) -> Option<String>,
}

/// Maps a connection metadata key to an HTTP header injected on every request.
pub struct MetadataHeader {
    pub metadata_key: &'static str,
    pub header_name: &'static str,
}

/// An app provider definition with its host rules.
pub struct AppProvider {
    pub provider: &'static str,
    pub display_name: &'static str,
    pub host_rules: &'static [HostRule],
    pub refresh: Option<&'static RefreshConfig>,
    /// Headers injected from connection metadata (e.g., project ID → x-goog-user-project).
    pub metadata_headers: &'static [MetadataHeader],
    /// Headers injected from credential fields (e.g., DD-API-KEY from credentials.apiKey).
    pub credential_headers: &'static [CredentialHeader],
    /// Query params injected from credential fields (e.g., Trello's `?key=...&token=...`).
    pub credential_params: &'static [CredentialParam],
    /// Optional host rewrite based on a credential field (e.g., Datadog site → regional endpoint).
    pub host_rewrite: Option<&'static HostRewrite>,
    /// Optional request finalizer for providers needing full request transformation
    /// (e.g., AWS SigV4 signing). Called after injection, before forwarding.
    pub finalizer: Option<RequestFinalizer>,
    /// Optional body transform for provider-specific request modifications.
    /// The handler decides per-request whether to act.
    pub body_transform: Option<BodyTransform>,
}

/// Shared refresh config for Atlassian OAuth APIs (Jira, Confluence).
static ATLASSIAN_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://auth.atlassian.com/oauth/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "ATLASSIAN_CLIENT_ID",
    client_secret_env: "ATLASSIAN_CLIENT_SECRET",
    body_format: TokenBodyFormat::Json,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for Todoist OAuth API.
static TODOIST_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://api.todoist.com/oauth/access_token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "TODOIST_CLIENT_ID",
    client_secret_env: "TODOIST_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Shared refresh config for all Google OAuth APIs.
static GOOGLE_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://oauth2.googleapis.com/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "GOOGLE_CLIENT_ID",
    client_secret_env: "GOOGLE_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for GitHub user tokens that expire after eight hours: a
/// GitHub App's by default, an OAuth App's when it opts in. Each refresh
/// rotates the refresh token. A token that does not expire is stored without
/// `expires_at`, so it is never refreshed.
static GITHUB_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://github.com/login/oauth/access_token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "GITHUB_CLIENT_ID",
    client_secret_env: "GITHUB_CLIENT_SECRET",
    body_format: TokenBodyFormat::Json,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for Supabase Management API OAuth (uses Basic auth).
static SUPABASE_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://api.supabase.com/v1/oauth/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "SUPABASE_CLIENT_ID",
    client_secret_env: "SUPABASE_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::BasicAuth,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for GitLab OAuth API.
static GITLAB_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://gitlab.com/oauth/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "GITLAB_CLIENT_ID",
    client_secret_env: "GITLAB_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for Bitbucket Cloud OAuth (Basic client auth, form body).
/// Bitbucket rotates refresh tokens on every use; `proxy::refresh` stores
/// the rotated one.
static BITBUCKET_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://bitbucket.org/site/oauth2/access_token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "BITBUCKET_CLIENT_ID",
    client_secret_env: "BITBUCKET_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::BasicAuth,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for Notion OAuth API (uses Basic auth + token rotation).
static NOTION_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://api.notion.com/v1/oauth/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "NOTION_CLIENT_ID",
    client_secret_env: "NOTION_CLIENT_SECRET",
    body_format: TokenBodyFormat::Json,
    client_auth: ClientCredentialMethod::BasicAuth,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for Dropbox OAuth API.
static DROPBOX_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://api.dropboxapi.com/oauth2/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "DROPBOX_CLIENT_ID",
    client_secret_env: "DROPBOX_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for LinkedIn OAuth API.
static LINKEDIN_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://www.linkedin.com/oauth/v2/accessToken",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "LINKEDIN_CLIENT_ID",
    client_secret_env: "LINKEDIN_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for Sentry OAuth API.
static SENTRY_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://sentry.io/oauth/token/",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "SENTRY_CLIENT_ID",
    client_secret_env: "SENTRY_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for Zoom OAuth API (uses Basic auth for client credentials).
static ZOOM_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://zoom.us/oauth/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "ZOOM_CLIENT_ID",
    client_secret_env: "ZOOM_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::BasicAuth,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Shared refresh config for all Microsoft 365 OAuth APIs (Outlook Mail, Calendar, Word, OneNote).
static MICROSOFT_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "MICROSOFT_CLIENT_ID",
    client_secret_env: "MICROSOFT_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for Linear OAuth API.
static LINEAR_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://api.linear.app/oauth/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "LINEAR_CLIENT_ID",
    client_secret_env: "LINEAR_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for Fathom AI OAuth API.
static FATHOM_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://api.fathom.ai/external/v1/oauth2/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "FATHOM_CLIENT_ID",
    client_secret_env: "FATHOM_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for X (Twitter) OAuth API (uses Basic auth for client credentials).
static X_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://api.x.com/2/oauth2/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "X_CLIENT_ID",
    client_secret_env: "X_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::BasicAuth,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for HubSpot OAuth API.
static HUBSPOT_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://api.hubapi.com/oauth/2026-03/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "HUBSPOT_CLIENT_ID",
    client_secret_env: "HUBSPOT_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for Zoho CRM OAuth (BYO clients only — the env vars match
/// the definition's envDefaults, so an operator-configured client refreshes).
static ZOHO_CRM_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://accounts.zoho.com/oauth/v2/token",
        alternates: &[],
    },
    requested_lifetimes: None,
    client_id_env: "ZOHO_CRM_CLIENT_ID",
    client_secret_env: "ZOHO_CRM_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Zendesk: every account issues and refreshes tokens on its own host, so
/// the endpoint is built from the connection's validated `instance_host`.
/// Global OAuth clients must use expiring tokens with refresh (Zendesk,
/// required since 2026-02-02); a JSON body, client pair in the body.
static ZENDESK_TOKEN_URL: TenantTokenUrl = TenantTokenUrl {
    host_field: "instance_host",
    zone: ".zendesk.com",
    path: "/oauth/tokens",
};

static ZENDESK_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Tenant(ZENDESK_TOKEN_URL),
    requested_lifetimes: Some(TokenLifetimes {
        access_secs: 30 * 60,
        refresh_secs: 30 * 24 * 60 * 60,
    }),
    client_id_env: "ZENDESK_CLIENT_ID",
    client_secret_env: "ZENDESK_CLIENT_SECRET",
    body_format: TokenBodyFormat::Json,
    client_auth: ClientCredentialMethod::Body,
    max_lifetime_secs: None,
    stale_token_error_codes: &[],
};

/// Refresh config for Salesforce (BYO External Client App only — there are no
/// platform credentials, so the env vars exist purely for the shared signature).
/// A connection stores its own endpoint: sandboxes, Developer Edition and
/// scratch orgs authenticate against `test.salesforce.com`.
static SALESFORCE_REFRESH: RefreshConfig = RefreshConfig {
    endpoint: TokenEndpoint::Fixed {
        url: "https://login.salesforce.com/services/oauth2/token",
        alternates: &["https://test.salesforce.com/services/oauth2/token"],
    },
    requested_lifetimes: None,
    client_id_env: "SALESFORCE_CLIENT_ID",
    client_secret_env: "SALESFORCE_CLIENT_SECRET",
    body_format: TokenBodyFormat::Form,
    client_auth: ClientCredentialMethod::Body,
    // Whatever lifetime Salesforce's token endpoint reports (often none, so
    // the one-hour default applied), the org's session timeout ends the token,
    // after as little as 15 minutes.
    max_lifetime_secs: Some(SALESFORCE_MAX_TOKEN_LIFETIME_SECS),
    // A token Salesforce ended early (session timeout, an admin revoking
    // sessions, a password reset): `INVALID_SESSION_ID` for an opaque token,
    // `INVALID_AUTH_HEADER` (message `INVALID_JWT_FORMAT`) for a JWT-based
    // one. The same codes can mean a refusal no refresh fixes (a session
    // policy); `proxy::stale_token` stops recovering when one recurs.
    stale_token_error_codes: &["INVALID_SESSION_ID", "INVALID_AUTH_HEADER"],
};

/// Maps a Datadog site code to its regional hostname, preserving the full
/// subdomain prefix — including compound ones like `http-intake.logs`.
fn datadog_host_for_site(site: &str, original_host: &str) -> Option<String> {
    let suffixes = [".datadoghq.com", ".datadoghq.eu", ".ddog-gov.com"];
    let subdomain = suffixes
        .iter()
        .find_map(|s| original_host.strip_suffix(s))
        .unwrap_or(original_host.split('.').next().unwrap_or("api"));

    let prefix = if !site.is_empty() {
        subdomain
            .strip_suffix(&format!(".{site}"))
            .unwrap_or(subdomain)
    } else {
        subdomain
    };

    Some(match site {
        "us1" | "" => format!("{prefix}.datadoghq.com"),
        "eu" | "eu1" => format!("{prefix}.datadoghq.eu"),
        "gov" | "us1-fed" => format!("{prefix}.ddog-gov.com"),
        other => format!("{prefix}.{other}.datadoghq.com"),
    })
}

/// Maps a Pylon connection's stored `region` to the API host that region is
/// served from. Pylon's API has two regional hosts and a token works only on
/// its own. The connect form accepts the region case- and
/// whitespace-insensitively but stores what was typed, so the same
/// normalization is applied here: what passed validation at connect time is
/// exactly what routes at injection time. Anything else is treated as US
/// (Pylon's documented default base URL) rather than steering the token at
/// an arbitrary host. The request host is ignored: every host rule of the
/// provider is one of the two regional API hosts, so the rewrite is the same
/// whichever one the agent called.
fn pylon_host_for_region(region: &str, _original_host: &str) -> Option<String> {
    Some(match region.trim().to_ascii_lowercase().as_str() {
        "eu" => "api.eu.usepylon.com".to_string(),
        _ => "api.usepylon.com".to_string(),
    })
}

/// Maps a PagerDuty connection's stored `region` to the REST API host that
/// region is served from. A key works only on its own region's host. The
/// connect form accepts the region case- and whitespace-insensitively but
/// stores what was typed, so the same normalization applies here. Anything
/// else is treated as US (PagerDuty's documented base URL) rather than
/// steering the key at an arbitrary host. Every host rule of the provider is
/// one of the two regional API hosts, so the request host is ignored.
fn pagerduty_host_for_region(region: &str, _original_host: &str) -> Option<String> {
    Some(match region.trim().to_ascii_lowercase().as_str() {
        "eu" => "api.eu.pagerduty.com".to_string(),
        _ => "api.pagerduty.com".to_string(),
    })
}

/// The Coralogix regions whose API answers on `api.<region>.coralogix.com`.
const CORALOGIX_REGIONS: &[&str] = &["us1", "us2", "us3", "eu1", "eu2", "ap1", "ap2", "ap3"];

/// Maps a Coralogix connection's stored `region` to that region's API host.
/// A key works only on its own region, so whichever Coralogix API host the
/// agent called (current or legacy name), the request goes to the
/// connection's own. The value is normalized exactly like the connect form
/// (case, whitespace, an optional `.coralogix.com` suffix) and must be a
/// known region: anything else declines the rewrite rather than building a
/// hostname out of a stored string.
fn coralogix_host_for_region(region: &str, _original_host: &str) -> Option<String> {
    let region = region.trim().to_ascii_lowercase();
    let region = region.strip_suffix(".coralogix.com").unwrap_or(&region);
    CORALOGIX_REGIONS
        .iter()
        .find(|r| **r == region)
        .map(|r| format!("api.{r}.coralogix.com"))
}

/// A Bearer rule on one dedicated API host (every path).
const fn bearer_host(host: &'static str) -> HostRule {
    HostRule {
        pattern: HostPattern::Exact(host),
        path_prefix: None,
        strategy: AuthStrategy::Bearer,
        intercept: false,
        credential_host_field: None,
    }
}

/// A `Basic user:pass` rule on one dedicated API host (every path).
const fn basic_host(host: &'static str) -> HostRule {
    HostRule {
        pattern: HostPattern::Exact(host),
        path_prefix: None,
        strategy: AuthStrategy::BasicCredentials,
        intercept: false,
        credential_host_field: None,
    }
}

/// Twilio's REST API products, each served on `<product>.twilio.com` (US1)
/// and on `<product>.<edge>.<region>.twilio.com` in the IE1 and AU1
/// processing regions. Exact hosts only, never a `.twilio.com` suffix: the
/// console, the marketing site, and customers' `*.twil.io` Functions share
/// the zone. The one list: it defines both `TWILIO_PRODUCTS` (which the
/// region rewrite accepts) and `TWILIO_HOST_RULES` (where the key goes), so
/// the two can never disagree.
macro_rules! twilio_products {
    ($($product:literal),* $(,)?) => {
        const TWILIO_PRODUCTS: &[&str] = &[$($product),*];
        const TWILIO_HOST_RULES: &[HostRule] = &[$(
            basic_host(concat!($product, ".twilio.com")),
            basic_host(concat!($product, ".dublin.ie1.twilio.com")),
            basic_host(concat!($product, ".sydney.au1.twilio.com")),
        )*];
    };
}

twilio_products!(
    "api",
    "messaging",
    "verify",
    "lookups",
    "conversations",
    "voice",
    "studio",
    "serverless",
    "taskrouter",
    "sync",
    "notify",
    "video",
    "numbers",
    "pricing",
    "insights",
    "trunking",
    "events",
    "intelligence",
    "content",
    "accounts",
    "monitor",
    "trusthub",
    "bulkexports",
    "chat",
    "proxy",
    "routes",
);

/// The Twilio product a known Twilio API host serves (`messaging` for
/// `messaging.dublin.ie1.twilio.com`), or `None` for any other host.
fn twilio_product_of(host: &str) -> Option<&'static str> {
    let host = host.to_ascii_lowercase();
    let product = host
        .strip_suffix(".dublin.ie1.twilio.com")
        .or_else(|| host.strip_suffix(".sydney.au1.twilio.com"))
        .or_else(|| host.strip_suffix(".twilio.com"))?;
    TWILIO_PRODUCTS.iter().copied().find(|p| *p == product)
}

/// Maps a Twilio connection's stored `region` to the same product's host in
/// that region. Twilio keeps API keys per region (a US1 key is refused in
/// IE1 and the reverse), so whichever regional host the agent called, the
/// request goes to the connection's own region. `us1` and anything unknown
/// map to the US1 host (Twilio's default) rather than building a hostname
/// out of a stored string; a host that is not a known product is left alone.
fn twilio_host_for_region(region: &str, original_host: &str) -> Option<String> {
    let product = twilio_product_of(original_host)?;
    Some(match region.trim().to_ascii_lowercase().as_str() {
        "ie1" => format!("{product}.dublin.ie1.twilio.com"),
        "au1" => format!("{product}.sydney.au1.twilio.com"),
        _ => format!("{product}.twilio.com"),
    })
}

// ── Provider registry ──────────────────────────────────────────────────

/// The PostgreSQL connection provider id (`app_connections.provider`).
pub const POSTGRES_PROVIDER: &str = "postgres";

/// The reserved zone a PostgreSQL connection's statements are judged under:
/// `<connection-id>.postgres.onecli.invalid`. `.invalid` is reserved by
/// RFC 2606 and can never resolve, so no HTTP request can ever reach it.
pub const POSTGRES_POLICY_ZONE: &str = ".postgres.onecli.invalid";

static APP_PROVIDERS: &[AppProvider] = &[
    AppProvider {
        provider: "salesforce",
        display_name: "Salesforce",
        // Every org answers on its own My Domain host, so the suffix rule is
        // broad and `credential_host_field` narrows it to the ONE host this
        // connection was issued for — no other tenant on the zone sees the
        // token. Scoped to the REST API path so the gateway never attaches a
        // credential to Visualforce, Experience Cloud or login traffic.
        host_rules: &[HostRule {
            pattern: HostPattern::Suffix(".my.salesforce.com"),
            path_prefix: Some("/services/data/"),
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: Some("instance_host"),
        }],
        refresh: Some(&SALESFORCE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: GITHUB_PROVIDER,
        display_name: "GitHub",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.github.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("github.com"),
                path_prefix: None,
                strategy: AuthStrategy::BasicXAccessToken,
                intercept: false,
                credential_host_field: None,
            },
            // A gist is a git repository too. Only a person's own account
            // reaches it: a GitHub App has no gist host.
            HostRule {
                pattern: HostPattern::Exact("gist.github.com"),
                path_prefix: None,
                strategy: AuthStrategy::BasicXAccessToken,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("raw.githubusercontent.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            // Release assets (`gh release upload`).
            HostRule {
                pattern: HostPattern::Exact("uploads.github.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&GITHUB_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: GITHUB_APP_PROVIDER,
        display_name: "GitHub App",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.github.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("github.com"),
                path_prefix: None,
                strategy: AuthStrategy::BasicXAccessToken,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("raw.githubusercontent.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("uploads.github.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: Some(BodyTransform::GitHubCommitTrailer),
    },
    AppProvider {
        provider: "gmail",
        display_name: "Gmail",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("gmail.googleapis.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            // Legacy endpoint — some clients still use www.googleapis.com/gmail/
            HostRule {
                pattern: HostPattern::Exact("www.googleapis.com"),
                path_prefix: Some("/gmail/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("www.googleapis.com"),
                path_prefix: Some("/batch/gmail/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-calendar",
        display_name: "Google Calendar",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("www.googleapis.com"),
                path_prefix: Some("/calendar/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("www.googleapis.com"),
                path_prefix: Some("/batch/calendar/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-drive",
        display_name: "Google Drive",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("www.googleapis.com"),
                path_prefix: Some("/drive/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("www.googleapis.com"),
                path_prefix: Some("/upload/drive/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("www.googleapis.com"),
                path_prefix: Some("/batch/drive/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-contacts",
        display_name: "Google Contacts",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("people.googleapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-docs",
        display_name: "Google Docs",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("docs.googleapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-sheets",
        display_name: "Google Sheets",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("sheets.googleapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-slides",
        display_name: "Google Slides",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("slides.googleapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-tasks",
        display_name: "Google Tasks",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("tasks.googleapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-keep",
        display_name: "Google Keep",
        host_rules: &[bearer_host("keep.googleapis.com")],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-chat",
        display_name: "Google Chat",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("chat.googleapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-forms",
        display_name: "Google Forms",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("forms.googleapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-classroom",
        display_name: "Google Classroom",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("classroom.googleapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-admin",
        display_name: "Google Admin",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("admin.googleapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-analytics",
        display_name: "Google Analytics",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("analyticsdata.googleapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-search-console",
        display_name: "Google Search Console",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("searchconsole.googleapis.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("www.googleapis.com"),
                path_prefix: Some("/webmasters/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-meet",
        display_name: "Google Meet",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("meet.googleapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "google-photos",
        display_name: "Google Photos",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("photoslibrary.googleapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "jira",
        display_name: "Jira",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.atlassian.com"),
                path_prefix: Some("/ex/jira/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("api.atlassian.com"),
                path_prefix: Some("/oauth/token/accessible-resources"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&ATLASSIAN_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "confluence",
        display_name: "Confluence",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.atlassian.com"),
                path_prefix: Some("/ex/confluence/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("api.atlassian.com"),
                path_prefix: Some("/oauth/token/accessible-resources"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&ATLASSIAN_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "youtube",
        display_name: "YouTube",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("www.googleapis.com"),
                path_prefix: Some("/youtube/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("www.googleapis.com"),
                path_prefix: Some("/upload/youtube/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("www.googleapis.com"),
                path_prefix: Some("/batch/youtube/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "vertex-ai",
        display_name: "Vertex AI",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Suffix("-aiplatform.googleapis.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("oauth2.googleapis.com"),
                path_prefix: Some("/token"),
                strategy: AuthStrategy::Bearer,
                intercept: true,
                credential_host_field: None,
            },
        ],
        refresh: Some(&GOOGLE_REFRESH),
        metadata_headers: &[MetadataHeader {
            metadata_key: "quotaProjectId",
            header_name: "x-goog-user-project",
        }],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "todoist",
        display_name: "Todoist",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.todoist.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&TODOIST_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "resend",
        display_name: "Resend",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.resend.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "cloudflare",
        display_name: "Cloudflare",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.cloudflare.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "notion",
        display_name: "Notion",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.notion.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&NOTION_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "dropbox",
        display_name: "Dropbox",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.dropboxapi.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("content.dropboxapi.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&DROPBOX_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "aws",
        display_name: "AWS",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Suffix(".amazonaws.com"),
                path_prefix: None,
                strategy: AuthStrategy::None,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Suffix(".api.aws"),
                path_prefix: None,
                strategy: AuthStrategy::None,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[
            CredentialHeader {
                credential_field: "accessKeyId",
                header_name: "x-onecli-aws-access-key-id",
            },
            CredentialHeader {
                credential_field: "secretAccessKey",
                header_name: "x-onecli-aws-secret-access-key",
            },
            CredentialHeader {
                credential_field: "region",
                header_name: "x-onecli-aws-region",
            },
        ],
        credential_params: &[],
        host_rewrite: None,
        finalizer: Some(RequestFinalizer::AwsSigV4),
        body_transform: None,
    },
    AppProvider {
        provider: "mongodb-atlas",
        display_name: "MongoDB Atlas",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("cloud.mongodb.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    // Navan: client_credentials token (re-minted from the stored client
    // id/secret/token_url). One API host for every region; EU connections
    // store `ta_region: "EU"`, which becomes the `X-ta-region` header Navan
    // requires on EU calls. US connections have no such field, so no header.
    AppProvider {
        provider: "navan",
        display_name: "Navan",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.navan.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[CredentialHeader {
            credential_field: "ta_region",
            header_name: "X-ta-region",
        }],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "flyio",
        display_name: "Fly.io",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.machines.dev"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("api.fly.io"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "docker",
        display_name: "Docker Hub",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("hub.docker.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "monday",
        display_name: "monday.com",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.monday.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "webflow",
        display_name: "Webflow",
        // Only the Data API host. Customer sites (`*.webflow.io`) and the
        // OAuth pages on `webflow.com` must never receive the token.
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.webflow.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        // Webflow access tokens do not expire and carry no refresh token.
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "linkedin",
        display_name: "LinkedIn",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.linkedin.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&LINKEDIN_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "vercel",
        display_name: "Vercel",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.vercel.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "supabase",
        display_name: "Supabase",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.supabase.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&SUPABASE_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "trello",
        display_name: "Trello",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.trello.com"),
            path_prefix: None,
            strategy: AuthStrategy::None,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[
            CredentialParam {
                credential_field: "apiKey",
                param_name: "key",
            },
            CredentialParam {
                credential_field: "access_token",
                param_name: "token",
            },
        ],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "gitlab",
        display_name: "GitLab",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("gitlab.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&GITLAB_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "bitbucket",
        display_name: "Bitbucket",
        host_rules: &[
            // REST API 2.0.
            HostRule {
                pattern: HostPattern::Exact("api.bitbucket.org"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            // git over HTTPS (clone/fetch/push).
            HostRule {
                pattern: HostPattern::Exact("bitbucket.org"),
                path_prefix: None,
                strategy: AuthStrategy::BasicXTokenAuth,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&BITBUCKET_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "jfrog-artifactory",
        display_name: "JFrog Artifactory",
        // Wildcard suffix: JFrog SaaS hosts are per-customer (`<name>.jfrog.io`).
        // The bare suffix alone would inject the token into ANY `*.jfrog.io`
        // host, so `credential_host_field` gates injection to the connection's
        // exact stored subdomain (see connect.rs).
        host_rules: &[HostRule {
            pattern: HostPattern::Suffix(".jfrog.io"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: Some("subdomain"),
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "snowflake",
        display_name: "Snowflake",
        // Wildcard suffix: Snowflake hosts are per-account
        // (`<org>-<account>.snowflakecomputing.com`). As with JFrog, the bare
        // suffix would inject the PAT into ANY tenant's host, so
        // `credential_host_field` gates injection to the connection's exact
        // stored host (see connect.rs).
        host_rules: &[HostRule {
            pattern: HostPattern::Suffix(".snowflakecomputing.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: Some("host"),
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: POSTGRES_PROVIDER,
        display_name: "PostgreSQL",
        // Never an HTTP destination: Postgres speaks its own wire protocol to
        // the gateway's database front door, which logs in with the stored
        // credentials itself. The reserved zone exists so the policy engine,
        // the reachable-apps gate and telemetry can name a connection's statements
        // the way they name HTTP requests (`dbproxy::policy_host`); `.invalid`
        // never resolves, and nothing is ever injected.
        host_rules: &[HostRule {
            pattern: HostPattern::Suffix(POSTGRES_POLICY_ZONE),
            path_prefix: None,
            strategy: AuthStrategy::None,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "stripe",
        display_name: "Stripe",
        // Stripe authenticates with API keys over `Authorization: Bearer` (the
        // docs also show `-u key:` Basic; Bearer is what the v2 surface uses
        // and both are accepted). `files.stripe.com` is the separate upload
        // host for the Files API and takes the SAME key, so it is listed
        // explicitly rather than reached with a suffix pattern — every other
        // *.stripe.com host (dashboard, checkout, js) is browser-facing and
        // must never receive the key.
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.stripe.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("files.stripe.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        // API keys don't expire; they're rotated in the Stripe Dashboard.
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "aws-role",
        display_name: "AWS Role",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Suffix(".amazonaws.com"),
                path_prefix: None,
                strategy: AuthStrategy::None,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Suffix(".api.aws"),
                path_prefix: None,
                strategy: AuthStrategy::None,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[
            CredentialHeader {
                credential_field: "roleArn",
                header_name: "x-onecli-aws-role-arn",
            },
            CredentialHeader {
                credential_field: "externalId",
                header_name: "x-onecli-aws-external-id",
            },
            CredentialHeader {
                credential_field: "region",
                header_name: "x-onecli-aws-assume-region",
            },
        ],
        credential_params: &[],
        host_rewrite: None,
        finalizer: Some(RequestFinalizer::AwsAssumeRole),
        body_transform: None,
    },
    AppProvider {
        provider: "datadog",
        display_name: "Datadog",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Suffix(".datadoghq.com"),
                path_prefix: None,
                strategy: AuthStrategy::None,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Suffix(".datadoghq.eu"),
                path_prefix: None,
                strategy: AuthStrategy::None,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Suffix(".ddog-gov.com"),
                path_prefix: None,
                strategy: AuthStrategy::None,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[
            CredentialHeader {
                credential_field: "apiKey",
                header_name: "DD-API-KEY",
            },
            CredentialHeader {
                credential_field: "appKey",
                header_name: "DD-APPLICATION-KEY",
            },
        ],
        credential_params: &[],
        host_rewrite: Some(&HostRewrite {
            credential_field: "site",
            template: datadog_host_for_site,
        }),
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "outlook-mail",
        display_name: "Outlook Mail",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/messages"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/mailFolders"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/sendMail"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/mailboxSettings"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/inferenceClassification"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/outlook"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/getMailTips"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/translateExchangeIds"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/contacts"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/contactFolders"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&MICROSOFT_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "outlook-calendar",
        display_name: "Outlook Calendar",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/calendar"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/events"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/findMeetingTimes"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/reminderView"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&MICROSOFT_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "microsoft-word",
        display_name: "Microsoft Word",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/drive"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/drives"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/sites"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/shares"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/followedSites"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&MICROSOFT_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "microsoft-onenote",
        display_name: "Microsoft OneNote",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/v1.0/me/onenote/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("graph.microsoft.com"),
                path_prefix: Some("/beta/me/onenote/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&MICROSOFT_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "zoom",
        display_name: "Zoom",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.zoom.us"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&ZOOM_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "affinity",
        display_name: "Affinity",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.affinity.co"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("mcp.affinity.co"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "sentry",
        display_name: "Sentry",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("sentry.io"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Suffix(".sentry.io"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&SENTRY_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "granola",
        display_name: "Granola",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("public-api.granola.ai"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "hubspot",
        display_name: "HubSpot",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.hubapi.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("api.hubspot.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: Some(&HUBSPOT_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "apollo-io",
        display_name: "Apollo.io",
        // Apollo users authenticate with `x-api-key`; a key presented as a
        // Bearer token is rejected (docs.apollo.io/reference/authentication).
        // The strategy is None and the key rides a credential header, exactly
        // like Datadog and Clay.
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.apollo.io"),
            path_prefix: None,
            strategy: AuthStrategy::None,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[CredentialHeader {
            credential_field: "apiKey",
            header_name: "x-api-key",
        }],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "posthog",
        display_name: "PostHog",
        // Private REST API, per region. OAuth access tokens (pha_) and
        // personal API keys (phx_) both authenticate with Bearer. The public
        // capture hosts (*.i.posthog.com) need no credential and are left
        // alone on purpose.
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("us.posthog.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("eu.posthog.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            // Legacy US host. Still serves the private API and is what many
            // agents and SDK examples default to.
            HostRule {
                pattern: HostPattern::Exact("app.posthog.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "clay",
        display_name: "Clay",
        // Clay's public API reads the key from `clay-api-key`, not
        // Authorization, so the strategy is None and the key rides a
        // credential header.
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.clay.com"),
            path_prefix: None,
            strategy: AuthStrategy::None,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[CredentialHeader {
            credential_field: "apiKey",
            header_name: "clay-api-key",
        }],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    // HeyReach's public API (documenter.getpostman.com/view/23808049/2sA2xb5F75)
    // reads its key from `X-API-KEY`, not Authorization, so the strategy is
    // None and the key is a credential header (as Apollo.io, Clay and
    // Dripify). api.heyreach.io also serves HeyReach's own web app backend,
    // so injection is scoped to the public API (`/api/public/`): the key only
    // ever reaches the surface it was issued for.
    AppProvider {
        provider: "heyreach",
        display_name: "HeyReach",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.heyreach.io"),
            path_prefix: Some("/api/public/"),
            strategy: AuthStrategy::None,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[CredentialHeader {
            // The trimmed copy the connect handler stores, not the raw form
            // field: a key pasted with a trailing newline would otherwise be
            // no valid header value, and every call would go out keyless.
            credential_field: "access_token",
            header_name: "X-API-KEY",
        }],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "linear",
        display_name: "Linear",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.linear.app"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&LINEAR_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "fathom",
        display_name: "Fathom",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.fathom.ai"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&FATHOM_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "attio",
        display_name: "Attio",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.attio.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        // Attio access tokens are non-expiring and there is no refresh grant.
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "x",
        display_name: "X",
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.x.com"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&X_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "fireflies",
        display_name: "Fireflies",
        // One host rule with `path_prefix: None` injects the bearer key on every
        // path of api.fireflies.ai — covering both the GraphQL API (/graphql) and
        // the hosted MCP server (/mcp), which share the same API key.
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.fireflies.ai"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "timeless",
        display_name: "Timeless",
        // One host rule with `path_prefix: None` injects the personal API token
        // as a standard Bearer on every path of api.timeless.day: the REST API
        // under /v1 and the hosted MCP server at /mcp/, which take the same
        // token (docs.timeless.day/api-reference, …/api-reference/mcp).
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("api.timeless.day"),
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "circleback",
        display_name: "Circleback",
        // The REST API lives under /api on the same host as the Circleback web
        // app (circleback.ai/docs/api), so the account API key is injected as a
        // standard Bearer under /api/ only, never on the web app's pages. The
        // hosted MCP server at /api/mcp uses its own OAuth, so a Bearer from
        // here is simply not what it accepts.
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("circleback.ai"),
            path_prefix: Some("/api/"),
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "pylon",
        display_name: "Pylon",
        // Pylon's API is served from two regional hosts and a token works
        // only on its own region (docs.usepylon.com, Authentication). Both
        // hosts take the token as a standard Bearer on every path: they are
        // dedicated API hosts, nothing else lives there. The connection's
        // stored `region` rewrites the upstream to the right host, so an
        // agent calling the documented US base URL reaches an EU tenant too.
        // The hosted MCP server at mcp.usepylon.com uses its own OAuth, so a
        // Bearer from here is not what it accepts and it is not a rule.
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.usepylon.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("api.eu.usepylon.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: Some(&HostRewrite {
            credential_field: "region",
            template: pylon_host_for_region,
        }),
        finalizer: None,
        body_transform: None,
    },
    // PagerDuty REST API v2 with a REST API key, sent as `Token token=<key>`
    // (developer.pagerduty.com, Authentication). Two regional hosts, and a
    // key works only on its own region's: the stored `region` rewrites the
    // upstream, so an agent calling the documented US base URL reaches an EU
    // account too. Only the REST API hosts: the Events API
    // (events.pagerduty.com) authenticates with a routing key in the body,
    // not this key, and the web app lives on the account's own subdomain.
    AppProvider {
        provider: "pagerduty",
        display_name: "PagerDuty",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.pagerduty.com"),
                path_prefix: None,
                strategy: AuthStrategy::PagerDutyToken,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("api.eu.pagerduty.com"),
                path_prefix: None,
                strategy: AuthStrategy::PagerDutyToken,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: Some(&HostRewrite {
            credential_field: "region",
            template: pagerduty_host_for_region,
        }),
        finalizer: None,
        body_transform: None,
    },
    // Coralogix with an API key as a standard Bearer. Exact hosts only, never
    // a `.coralogix.com` suffix: every team's web app lives on a subdomain of
    // the same zones (`<team>.app.cx498.coralogix.com`), and ingestion uses
    // its own Send-Your-Data key on `ingress.*`. Current per-region API hosts
    // plus the legacy names existing scripts still call; the stored `region`
    // rewrites any of them to the connection's own region.
    AppProvider {
        provider: "coralogix",
        display_name: "Coralogix",
        host_rules: &[
            bearer_host("api.us1.coralogix.com"),
            bearer_host("api.us2.coralogix.com"),
            bearer_host("api.us3.coralogix.com"),
            bearer_host("api.eu1.coralogix.com"),
            bearer_host("api.eu2.coralogix.com"),
            bearer_host("api.ap1.coralogix.com"),
            bearer_host("api.ap2.coralogix.com"),
            bearer_host("api.ap3.coralogix.com"),
            // Legacy per-region API names (US1, US2, EU1, AP1, AP2).
            bearer_host("api.coralogix.us"),
            bearer_host("api.cx498.coralogix.com"),
            bearer_host("api.coralogix.com"),
            bearer_host("api.coralogix.in"),
            bearer_host("api.coralogixsg.com"),
            // Legacy `ng-api-http` query hosts.
            bearer_host("ng-api-http.coralogix.us"),
            bearer_host("ng-api-http.cx498.coralogix.com"),
            bearer_host("ng-api-http.us3.coralogix.com"),
            bearer_host("ng-api-http.coralogix.com"),
            bearer_host("ng-api-http.eu2.coralogix.com"),
            bearer_host("ng-api-http.coralogix.in"),
            bearer_host("ng-api-http.coralogixsg.com"),
            bearer_host("ng-api-http.ap3.coralogix.com"),
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: Some(&HostRewrite {
            credential_field: "region",
            template: coralogix_host_for_region,
        }),
        finalizer: None,
        body_transform: None,
    },
    // Dripify: the key rides an `X-Api-Key` header, not Authorization, so the
    // strategy is None and the key is a credential header (as Apollo.io and
    // Clay). The Open API has its own host, api.dripify.com, so that rule
    // needs no path prefix. The hosted MCP server takes the same key but lives
    // on the web app's host (app.dripify.com/api/v1/mcp), so that rule is
    // scoped to the MCP path: a browser page load never carries the key.
    AppProvider {
        provider: "dripify",
        display_name: "Dripify",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.dripify.com"),
                path_prefix: None,
                strategy: AuthStrategy::None,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("app.dripify.com"),
                path_prefix: Some("/api/v1/mcp/"),
                strategy: AuthStrategy::None,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[CredentialHeader {
            // The trimmed copy the connect handler stores, not the raw form
            // field: a key pasted with a trailing newline would otherwise be
            // sent verbatim and rejected.
            credential_field: "access_token",
            header_name: "X-Api-Key",
        }],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    // Onyx Cloud with an API key or Personal Access Token as a Bearer
    // (docs.onyx.app, Overview & Auth). cloud.onyx.app serves the web app as
    // well, so injection is scoped to the REST API (`/api/`) and the hosted
    // MCP server (`/mcp`): a browser page load never carries the key.
    // Self-hosted Onyx runs on the customer's own domain and is not covered.
    AppProvider {
        provider: "onyx",
        display_name: "Onyx",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("cloud.onyx.app"),
                path_prefix: Some("/api/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("cloud.onyx.app"),
                path_prefix: Some("/mcp/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    // Twilio REST APIs with an API key (or the Account SID and Auth Token),
    // sent as `Basic base64(KeySid:KeySecret)`. The connect step stores the
    // pair, already joined, as `access_token`. Credentials are per region, so
    // the stored `region` rewrites any product host to the connection's own
    // region (see `twilio_host_for_region`).
    AppProvider {
        provider: "twilio",
        display_name: "Twilio",
        host_rules: TWILIO_HOST_RULES,
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: Some(&HostRewrite {
            credential_field: "region",
            template: twilio_host_for_region,
        }),
        finalizer: None,
        body_transform: None,
    },
    // Context.dev (docs.context.dev, Authentication) with one API key as a
    // Bearer: every path of the REST API host and of the reader and search
    // shortcuts (r. and s.context.dev, URL shortcuts), and only the MCP
    // server's path on mcp.context.dev, which also serves Context.dev's own
    // OAuth endpoints (/authorize, /token, /register) that must never carry
    // the key.
    AppProvider {
        provider: "context-dev",
        display_name: "Context.dev",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.context.dev"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("r.context.dev"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("s.context.dev"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("mcp.context.dev"),
                path_prefix: Some("/mcp/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    // Tavily (docs.tavily.com, Headers & Authentication) with one API key as a
    // Bearer: every path of the REST API host, and only the MCP server's path
    // on mcp.tavily.com, which also serves Tavily's own OAuth endpoints
    // (/authorize, /token, /register) that must never carry the key.
    AppProvider {
        provider: "tavily",
        display_name: "Tavily",
        host_rules: &[
            HostRule {
                pattern: HostPattern::Exact("api.tavily.com"),
                path_prefix: None,
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
            HostRule {
                pattern: HostPattern::Exact("mcp.tavily.com"),
                path_prefix: Some("/mcp/"),
                strategy: AuthStrategy::Bearer,
                intercept: false,
                credential_host_field: None,
            },
        ],
        refresh: None,
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "zendesk",
        display_name: "Zendesk",
        // Every account answers on its own `<subdomain>.zendesk.com`, so the
        // suffix rule is broad and `credential_host_field` narrows it to the
        // ONE host this connection was issued for. Scoped to the API path so
        // the token never reaches the account's Help Center or OAuth pages.
        host_rules: &[HostRule {
            pattern: HostPattern::Suffix(".zendesk.com"),
            path_prefix: Some("/api/"),
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: Some("instance_host"),
        }],
        // Expiring access tokens with a refresh token, renewed on the
        // account's own host (see `ZENDESK_REFRESH`).
        refresh: Some(&ZENDESK_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: "zoho-crm",
        display_name: "Zoho CRM",
        // US data center only, by construction: the definition hardcodes
        // accounts.zoho.com and defaults api_domain to www.zohoapis.com.
        host_rules: &[HostRule {
            pattern: HostPattern::Exact("www.zohoapis.com"),
            path_prefix: None,
            strategy: AuthStrategy::ZohoOauthtoken,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&ZOHO_CRM_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
    AppProvider {
        provider: CUSTOM_OAUTH_PROVIDER,
        display_name: "Custom OAuth app",
        // Any API with standard OAuth 2.0 sign-in, through an app the admin
        // registered with it. `Authorization: Bearer` on every path of the
        // hosts the connection declares, and nowhere else.
        host_rules: &[HostRule {
            pattern: HostPattern::Declared,
            path_prefix: None,
            strategy: AuthStrategy::Bearer,
            intercept: false,
            credential_host_field: None,
        }],
        refresh: Some(&CUSTOM_OAUTH_REFRESH),
        metadata_headers: &[],
        credential_headers: &[],
        credential_params: &[],
        host_rewrite: None,
        finalizer: None,
        body_transform: None,
    },
];

// ── Public API ─────────────────────────────────────────────────────────

/// Vendor OAuth client groups: apps that share one vendor OAuth client, whose
/// BYOC config is stored once under the group key (`app_configs.provider =
/// "google"`). Mirrors `configurable.group` in `packages/api/src/apps` (parity
/// is asserted by `apps/oauth/groups.test.ts`). Deliberately explicit rather than
/// derived from `GOOGLE_REFRESH`: `vertex-ai` shares that refresh config but is
/// a credentials-import app with no BYOC client.
pub static OAUTH_CLIENT_GROUPS: &[(&str, &[&str])] = &[
    (
        "google",
        &[
            "gmail",
            "google-admin",
            "google-analytics",
            "google-calendar",
            "google-chat",
            "google-classroom",
            "google-contacts",
            "google-docs",
            "google-drive",
            "google-forms",
            "google-keep",
            "google-meet",
            "google-photos",
            "google-search-console",
            "google-sheets",
            "google-slides",
            "google-tasks",
            "youtube",
        ],
    ),
    ("atlassian", &["confluence", "jira"]),
    (
        "microsoft",
        &[
            "microsoft-onenote",
            "microsoft-word",
            "outlook-calendar",
            "outlook-mail",
        ],
    ),
];

/// The vendor OAuth client group a provider belongs to, if any.
#[must_use]
pub fn oauth_client_group(provider: &str) -> Option<&'static str> {
    OAUTH_CLIENT_GROUPS
        .iter()
        .find_map(|(group, members)| members.contains(&provider).then_some(*group))
}

/// The `app_configs.provider` keys to read for a provider, most specific
/// first: a legacy per-app row, then the vendor group row.
#[must_use]
pub fn config_keys_for(provider: &str) -> Vec<&str> {
    let mut keys = vec![provider];
    if let Some(group) = oauth_client_group(provider) {
        keys.push(group);
    }
    keys
}

/// Iterate over all registered providers.
fn all_providers() -> impl Iterator<Item = &'static AppProvider> {
    APP_PROVIDERS.iter()
}

/// Return the request finalizer for the first matching provider, if any.
#[must_use]
pub fn finalizer_for_host(hostname: &str) -> Option<RequestFinalizer> {
    all_providers().find_map(|p| {
        p.host_rules
            .iter()
            .any(|r| host_rule_matches(r, hostname))
            .then_some(p.finalizer)
            .flatten()
    })
}

/// Return the request finalizer for a specific provider by ID.
#[must_use]
pub fn finalizer_for_provider(provider: &str) -> Option<RequestFinalizer> {
    all_providers().find_map(|p| (p.provider == provider).then_some(p.finalizer).flatten())
}

#[must_use]
pub fn body_transform_for_provider(provider: &str) -> Option<BodyTransform> {
    all_providers().find_map(|p| {
        (p.provider == provider)
            .then_some(p.body_transform)
            .flatten()
    })
}

/// Given a hostname, return the first matching provider's (id, display_name).
/// Returns `None` if no provider matches.
#[must_use]
pub fn provider_for_host(hostname: &str) -> Option<(&'static str, &'static str)> {
    all_providers().find_map(|p| {
        p.host_rules
            .iter()
            .any(|r| host_rule_matches(r, hostname))
            .then_some((p.provider, p.display_name))
    })
}

/// Whether `path` falls under a host rule's `path_prefix` — exactly the paths
/// that rule's injection pattern (`{prefix}*`) puts the credential on. Defined
/// by `inject::path_matches` itself so that the requests a provider is
/// IDENTIFIED for (its per-request access check, availability gate, policy adoption) are
/// never narrower than the ones its credential reaches: `/batch/drive` (no
/// trailing slash, a live Drive batch endpoint) carries the Drive token, so it
/// must be judged as Drive too.
fn path_under_prefix(path: &str, prefix: &str) -> bool {
    inject::path_matches(path, &format!("{prefix}*"))
}

/// Given a hostname and request path, return the best matching provider's (id, display_name).
///
/// For shared hosts (e.g., `www.googleapis.com`), uses the path prefix to disambiguate
/// between providers (Gmail on `/gmail/*`, Calendar on `/calendar/*`, etc.).
/// Falls back to the first host-only match only for dedicated subdomains; shared hosts
/// with path-scoped providers return `None` when no prefix matches.
#[must_use]
pub fn provider_for_host_and_path(
    hostname: &str,
    path: &str,
) -> Option<(&'static str, &'static str)> {
    // First try: match both host and path prefix
    let path_match = all_providers().find_map(|p| {
        p.host_rules
            .iter()
            .any(|r| {
                host_rule_matches(r, hostname)
                    && r.path_prefix
                        .is_some_and(|pfx| path_under_prefix(path, pfx))
            })
            .then_some((p.provider, p.display_name))
    });
    if path_match.is_some() {
        return path_match;
    }

    // Fallback: host-only match for dedicated subdomains (e.g., gmail.googleapis.com).
    // Skip when the host has path-scoped providers (shared hosts like
    // www.googleapis.com) — the first match would be arbitrary and misleading.
    if host_has_path_scoped_providers(hostname) {
        return None;
    }
    provider_for_host(hostname)
}

/// Returns true when any provider registered for `hostname` uses path-prefix
/// scoped rules, indicating a shared host where the host-only fallback would
/// be ambiguous (e.g., `www.googleapis.com`).
pub fn host_has_path_scoped_providers(hostname: &str) -> bool {
    all_providers().any(|p| {
        p.host_rules
            .iter()
            .any(|r| host_rule_matches(r, hostname) && r.path_prefix.is_some())
    })
}

/// Given a hostname, return all provider names that have at least one host rule
/// matching it. Multiple providers can share the same host with different path
/// prefixes (e.g., Gmail on `/gmail/` and Calendar on `/calendar/`).
pub fn providers_for_host(hostname: &str) -> Vec<&'static str> {
    let mut providers = Vec::new();
    for provider in all_providers() {
        for rule in provider.host_rules {
            if host_rule_matches(rule, hostname) {
                providers.push(provider.provider);
                break;
            }
        }
    }
    providers
}

/// A host that belongs to a host-bound provider but must NEVER receive its
/// credential: a generic entry point an agent reaches for when it does not
/// know the tenant's own host.
#[derive(Debug)]
pub struct AliasHost {
    pub host: &'static str,
    pub provider: &'static str,
    /// The API surface that only exists on the tenant's bound host. An
    /// uncredentialed 404 under it on this alias means "wrong host", not
    /// "no such resource"; 404s elsewhere on the alias stay genuine.
    pub wrong_host_404_prefix: &'static str,
}

/// Generic entry points of host-bound providers (see [`AliasHost`]). A
/// request here is a wrong-host request, not a request for an unknown
/// service, so the gateway answers it with the provider's own guidance (the
/// bound host, or the native connect link) instead of the generic "add a
/// custom credential" nudge.
///
/// Deliberately a separate table from `host_rules`: nothing here takes part
/// in injection, so adding an alias can never widen where a token is sent.
static ALIAS_HOSTS: &[AliasHost] = &[
    AliasHost {
        host: "login.salesforce.com",
        provider: "salesforce",
        wrong_host_404_prefix: "/services/data/",
    },
    AliasHost {
        host: "test.salesforce.com",
        provider: "salesforce",
        wrong_host_404_prefix: "/services/data/",
    },
    AliasHost {
        host: "api.salesforce.com",
        provider: "salesforce",
        wrong_host_404_prefix: "/services/data/",
    },
    // Snowflake's marketing/API-docs domain and its Snowsight web app: an
    // account's SQL API lives only on `<org>-<account>.snowflakecomputing.com`.
    AliasHost {
        host: "api.snowflake.com",
        provider: "snowflake",
        wrong_host_404_prefix: "/api/v2/",
    },
    AliasHost {
        host: "app.snowflake.com",
        provider: "snowflake",
        wrong_host_404_prefix: "/api/v2/",
    },
];

/// The alias entry for `hostname`, if it is one.
#[must_use]
pub fn alias_host(hostname: &str) -> Option<&'static AliasHost> {
    let host = normalize_host(hostname);
    ALIAS_HOSTS.iter().find(|a| a.host == host)
}

/// The registry entry for a provider id.
fn provider_by_id(provider: &str) -> Option<&'static AppProvider> {
    all_providers().find(|p| p.provider == provider)
}

/// The rule that pins `provider`'s credential to one stored tenant host (its
/// `credential_host_field` rule): Salesforce, Snowflake, JFrog. `None` for a
/// provider without a host gate.
fn host_gate_rule(provider: &str) -> Option<&'static HostRule> {
    provider_by_id(provider)?
        .host_rules
        .iter()
        .find(|r| r.credential_host_field.is_some())
}

/// Whether `provider` pins its credential to one stored tenant host.
#[cfg(test)]
fn is_host_bound(provider: &str) -> bool {
    host_gate_rule(provider).is_some()
}

/// Host-bound providers whose whole host zone is tenant API hosts, so an
/// uncredentialed 404 on a sibling tenant host there means "wrong host":
/// every `*.snowflakecomputing.com` is some account's SQL API, and every
/// `*.my.salesforce.com` some org's My Domain. Deliberately NOT JFrog: its
/// zone also serves public hosts (`releases.jfrog.io`) whose 404s are real.
static TENANT_ONLY_ZONES: &[&str] = &["salesforce", "snowflake"];

/// Whether a 404 on a sibling host in `provider`'s zone means the agent
/// called the wrong tenant (see `TENANT_ONLY_ZONES`).
#[must_use]
pub fn zone_404_means_wrong_host(provider: &str) -> bool {
    TENANT_ONLY_ZONES.contains(&provider)
}

/// The non-secret connection metadata key every host-bound connection
/// records its bound host under, whatever credential field the provider's
/// gate reads (`instance_host`, `host`, `subdomain`). Written by the API at
/// connect time; read here only to TELL an agent where to go — injection
/// always decides on the decrypted credential field, never on this.
pub const BOUND_HOST_METADATA_KEY: &str = "bound_host";

/// The app an auth failure on `hostname` + `path` should be explained by, as
/// (id, display_name): the injecting provider for that host/path, else the
/// provider owning the host as a non-injecting alias. Used only to pick
/// guidance, never to inject.
#[must_use]
pub fn guidance_provider_for(hostname: &str, path: &str) -> Option<(&'static str, &'static str)> {
    provider_for_host_and_path(hostname, path).or_else(|| {
        let alias = alias_host(hostname)?;
        let provider = provider_by_id(alias.provider)?;
        Some((provider.provider, provider.display_name))
    })
}

/// Whether a connection of `provider` is the one an auth failure on
/// `hostname` + `path` is about: a host rule of the provider covers the
/// request, or the host is the provider's non-injecting alias. The
/// per-provider form of [`guidance_provider_for`], for a host several apps
/// share (`www.googleapis.com` carries Gmail, Calendar and Drive, each on its
/// own path). Used only to pick guidance, never to inject.
#[must_use]
pub fn provider_explains(provider: &str, hostname: &str, path: &str) -> bool {
    provider_matches_host_and_path(provider, hostname, path)
        || alias_host(hostname).is_some_and(|alias| alias.provider == provider)
}

/// The path prefix a host-gated provider injects on (e.g. Salesforce's
/// `/services/data/`), so a wrong-host answer can also correct a wrong path.
#[must_use]
pub fn bound_host_path_prefix(provider: &str) -> Option<&'static str> {
    host_gate_rule(provider)?.path_prefix
}

/// A bare DNS hostname: dot-separated LDH labels, nothing else. A stored
/// bound host is echoed to the agent as `https://<host>…`, so a value with a
/// `?`, `#`, `@` or anything outside the label alphabet (which
/// `normalize_host` does not strip) must never be vouched for.
#[must_use]
pub fn is_bare_hostname(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

/// The provider id of a custom OAuth app (`packages/api/src/apps/custom-oauth.ts`).
pub const CUSTOM_OAUTH_PROVIDER: &str = "custom-oauth";

/// The credentials and metadata key holding the hosts a declared-host
/// connection injects on: a JSON array of bare hostnames.
pub const DECLARED_HOSTS_KEY: &str = "api_hosts";

/// Whether `provider` injects on the hosts each connection declares
/// ([`HostPattern::Declared`]) rather than on fixed hosts.
#[must_use]
pub fn declares_hosts(provider: &str) -> bool {
    provider_by_id(provider).is_some_and(|app| {
        app.host_rules
            .iter()
            .any(|r| matches!(r.pattern, HostPattern::Declared))
    })
}

/// Whether a declared-host connection's `stored` credentials or metadata
/// (an object with a [`DECLARED_HOSTS_KEY`] array) declare `hostname`.
/// Compares full normalized hosts, and only public hostnames count, so a
/// missing, malformed or URL-shaped entry declares nothing (fail-closed).
#[must_use]
pub fn declares_host(provider: &str, stored: Option<&serde_json::Value>, hostname: &str) -> bool {
    if !declares_hosts(provider) {
        return false;
    }
    let hostname = normalize_host(hostname);
    stored
        .and_then(|v| v.get(DECLARED_HOSTS_KEY))
        .and_then(serde_json::Value::as_array)
        .is_some_and(|hosts| {
            hosts.iter().filter_map(serde_json::Value::as_str).any(|h| {
                let h = h.trim().to_ascii_lowercase();
                is_public_hostname(&h) && h == hostname
            })
        })
}

/// Return the path pattern for the first matching host rule of a provider.
/// For providers with multiple rules on the same host, use `build_app_injection_rules` instead.
#[cfg(test)]
pub fn path_pattern_for(provider: &str, hostname: &str) -> String {
    provider_by_id(provider)
        .and_then(|app| {
            app.host_rules
                .iter()
                .find(|r| host_rule_matches(r, hostname))
        })
        .and_then(|rule| rule.path_prefix)
        .map_or_else(|| "*".to_string(), |prefix| format!("{prefix}*"))
}

/// Build injections for the first matching host rule (single-rule providers).
/// For multi-rule providers (e.g., Google Drive), use `build_app_injection_rules`.
#[cfg(test)]
pub fn build_app_injections(provider: &str, hostname: &str, token: &str) -> Vec<Injection> {
    let Some(app) = provider_by_id(provider) else {
        return vec![];
    };

    let rule = app
        .host_rules
        .iter()
        .find(|r| host_rule_matches(r, hostname));
    let Some(rule) = rule else { return vec![] };

    match rule.strategy {
        AuthStrategy::Bearer => vec![Injection::SetHeader {
            name: "authorization".to_string(),
            value: format!("Bearer {token}").into(),
        }],
        AuthStrategy::BasicXAccessToken => {
            let b64 = base64::engine::general_purpose::STANDARD;
            let encoded = b64.encode(format!("x-access-token:{token}"));
            vec![Injection::SetHeader {
                name: "authorization".to_string(),
                value: format!("Basic {encoded}").into(),
            }]
        }
        AuthStrategy::BasicXTokenAuth => {
            vec![basic_credentials_header(&format!("x-token-auth:{token}"))]
        }
        AuthStrategy::ZohoOauthtoken => vec![Injection::SetHeader {
            name: "authorization".to_string(),
            value: format!("Zoho-oauthtoken {token}").into(),
        }],
        AuthStrategy::PagerDutyToken => vec![Injection::SetHeader {
            name: "authorization".to_string(),
            value: format!("Token token={token}").into(),
        }],
        AuthStrategy::BasicCredentials => vec![basic_credentials_header(token)],
        AuthStrategy::None => vec![],
    }
}

/// `Authorization: Basic base64("user:pass")` from a stored `user:pass` pair.
fn basic_credentials_header(pair: &str) -> Injection {
    let b64 = base64::engine::general_purpose::STANDARD;
    Injection::SetHeader {
        name: "authorization".to_string(),
        value: format!("Basic {}", b64.encode(pair)).into(),
    }
}

/// Build injection rules for all matching host rules of a provider on a given host.
/// Returns one `(path_pattern, injections)` pair per matching rule. This handles
/// providers with multiple rules on the same host (e.g., Google Drive has `/drive/`
/// and `/upload/drive/` on `www.googleapis.com`).
pub fn build_app_injection_rules(
    provider: &str,
    hostname: &str,
    token: &str,
) -> Vec<(String, Vec<Injection>)> {
    let Some(app) = provider_by_id(provider) else {
        return vec![];
    };

    // A declared-host rule is built for whatever host it is asked about: the
    // caller selected the connection for this host and its host gate
    // (`declares_host`) already refused every host it does not declare.
    app.host_rules
        .iter()
        .filter(|r| host_rule_matches(r, hostname) || matches!(r.pattern, HostPattern::Declared))
        .map(|rule| {
            let pattern = rule
                .path_prefix
                .map_or_else(|| "*".to_string(), |prefix| format!("{prefix}*"));
            let injections = match rule.strategy {
                AuthStrategy::Bearer => vec![Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: format!("Bearer {token}").into(),
                }],
                AuthStrategy::BasicXAccessToken => {
                    let b64 = base64::engine::general_purpose::STANDARD;
                    let encoded = b64.encode(format!("x-access-token:{token}"));
                    vec![Injection::SetHeader {
                        name: "authorization".to_string(),
                        value: format!("Basic {encoded}").into(),
                    }]
                }
                AuthStrategy::BasicXTokenAuth => {
                    vec![basic_credentials_header(&format!("x-token-auth:{token}"))]
                }
                AuthStrategy::ZohoOauthtoken => vec![Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: format!("Zoho-oauthtoken {token}").into(),
                }],
                AuthStrategy::PagerDutyToken => vec![Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: format!("Token token={token}").into(),
                }],
                AuthStrategy::BasicCredentials => vec![basic_credentials_header(token)],
                AuthStrategy::None => vec![],
            };
            (pattern, injections)
        })
        .collect()
}

/// Check if a specific provider has host rules matching both the hostname and path.
#[must_use]
pub fn provider_matches_host_and_path(provider: &str, hostname: &str, path: &str) -> bool {
    provider_by_id(provider).is_some_and(|app| {
        app.host_rules.iter().any(|r| {
            host_rule_matches(r, hostname)
                && r.path_prefix.is_none_or(|pfx| path_under_prefix(path, pfx))
        })
    })
}

/// Like [`provider_matches_host_and_path`], but matches ONLY through a
/// **path-scoped** host rule (`path_prefix` set and the request path under it) —
/// never a bare host/suffix rule. Path-scoped rules mark a legacy/mirror
/// endpoint of a specific API surface (e.g. Gmail's `www.googleapis.com/gmail/`
/// mirror of `gmail.googleapis.com`), so they are safe to fold into a
/// TOOL-scoped policy match; a broad credential-zone rule (e.g. AWS's bare
/// `*.amazonaws.com`) is deliberately excluded so a tool-scoped rule can't bleed
/// across sibling services on the same zone.
#[must_use]
pub fn provider_matches_path_scoped(provider: &str, hostname: &str, path: &str) -> bool {
    provider_by_id(provider).is_some_and(|app| {
        app.host_rules.iter().any(|r| {
            host_rule_matches(r, hostname)
                && r.path_prefix
                    .is_some_and(|pfx| path_under_prefix(path, pfx))
        })
    })
}

/// Test helper: a representative `(provider, host, path)` for every host rule
/// that attaches a credential to a FORWARDED request — a concrete host matching
/// the rule's pattern and a path under its prefix. Excludes intercept rules
/// (synthetic-token, never forwarded) and per-tenant suffix rules gated on a
/// stored credential host — as SAMPLES only; the runtime matcher
/// (`provider_matches_host_and_path`) intentionally still covers those hosts, so
/// a whole-app rule governs them too (enforcement ⊇ injection, monotonic — a
/// per-tenant/intercept host can't be sampled statically, not that it's
/// unenforced). Backs the enforcement-⊇-injection invariant test.
///
/// Not `#[cfg(test)]`: the invariant test lives in the binary crate (beside
/// the catalog), and a dependency's `cfg(test)` is never active when a
/// dependent's tests compile. Hidden instead — test support, not API.
#[doc(hidden)]
pub fn injection_surface_samples() -> Vec<(&'static str, String, String)> {
    let mut out = Vec::new();
    for p in all_providers() {
        for r in p.host_rules {
            if r.intercept || r.credential_host_field.is_some() {
                continue;
            }
            let host = match r.pattern {
                HostPattern::Exact(h) => h.to_string(),
                HostPattern::Suffix(s) => format!("probe{s}"),
                // No static host: a policy names the host itself.
                HostPattern::Declared => continue,
            };
            let path = r
                .path_prefix
                .map_or_else(|| "/".to_string(), |pfx| format!("{pfx}probe"));
            out.push((p.provider, host, path));
        }
    }
    out
}

/// Look up the display name for a provider slug (e.g., "jira" -> "Jira").
#[must_use]
pub fn display_name_for_provider(provider: &str) -> Option<&'static str> {
    provider_by_id(provider).map(|p| p.display_name)
}

/// Get the refresh config for a provider, if it supports token refresh.
#[must_use]
pub fn refresh_config(provider: &str) -> Option<&'static RefreshConfig> {
    provider_by_id(provider).and_then(|p| p.refresh)
}

/// Get metadata-to-header mappings for a provider.
#[must_use]
pub fn metadata_headers(provider: &str) -> &'static [MetadataHeader] {
    provider_by_id(provider)
        .map(|p| p.metadata_headers)
        .unwrap_or(&[])
}

/// Get credential-to-header mappings for a provider.
#[must_use]
pub fn credential_headers(provider: &str) -> &'static [CredentialHeader] {
    provider_by_id(provider)
        .map(|p| p.credential_headers)
        .unwrap_or(&[])
}

/// Get credential-to-query-param mappings for a provider.
#[must_use]
pub fn credential_params(provider: &str) -> &'static [CredentialParam] {
    provider_by_id(provider)
        .map(|p| p.credential_params)
        .unwrap_or(&[])
}

/// Compute the rewritten upstream host for a provider based on credential fields.
/// Returns `None` if the provider has no host rewrite rule, the credential field is
/// missing, or the template declines to rewrite (e.g., MCP hosts that should pass through).
pub fn rewrite_host(
    provider: &str,
    creds: &serde_json::Value,
    original_host: &str,
) -> Option<String> {
    let hw = provider_by_id(provider)?.host_rewrite?;
    let field_value = creds.get(hw.credential_field)?.as_str()?;
    (hw.template)(field_value, original_host)
}

/// Returns true if the provider has any host rule that injects an Authorization header.
/// Providers using only credential_headers (e.g., Datadog) return false.
pub fn needs_access_token(provider: &str) -> bool {
    provider_by_id(provider)
        .map(|p| {
            p.host_rules
                .iter()
                .any(|r| !matches!(r.strategy, AuthStrategy::None))
        })
        .unwrap_or(false)
}

/// For a host-gated rule (e.g. JFrog's `*.jfrog.io`), return the credential
/// JSON field holding the connection's stored host. `None` when no matching
/// rule carries a host gate.
#[must_use]
pub fn credential_host_field(provider: &str, hostname: &str) -> Option<&'static str> {
    provider_by_id(provider)?
        .host_rules
        .iter()
        .find(|r| host_rule_matches(r, hostname))?
        .credential_host_field
}

/// Normalize a host for equality comparison: strip any `scheme://` prefix, cut
/// at the first path separator, drop a trailing `:port`, and lowercase.
/// Both the request host and the stored credential host are normalized before
/// comparison so `"https://MyCompany.JFrog.io/"` and `"mycompany.jfrog.io"` match.
#[must_use]
pub fn normalize_host(s: &str) -> String {
    let mut h = s.trim();
    if let Some(idx) = h.find("://") {
        h = &h[idx + 3..];
    }
    if let Some(idx) = h.find('/') {
        h = &h[..idx];
    }
    if let Some(idx) = h.find(':') {
        h = &h[..idx];
    }
    h.to_ascii_lowercase()
}

/// Check whether any provider matching this hostname has intercept rules.
/// Used to decide whether to pre-compute interception data at resolution time.
pub fn host_has_intercept_rules(hostname: &str) -> bool {
    all_providers().any(|p| {
        p.host_rules.iter().any(|r| r.intercept)
            && p.host_rules.iter().any(|r| host_rule_matches(r, hostname))
    })
}

/// Check whether a request should be intercepted with a synthetic token response.
/// Returns true when any provider has a host rule matching the hostname and path
/// with `intercept: true`.
pub fn is_intercept_target(hostname: &str, path: &str) -> bool {
    all_providers().any(|p| {
        p.host_rules.iter().any(|r| {
            r.intercept
                && host_rule_matches(r, hostname)
                && r.path_prefix.is_none_or(|pfx| path.starts_with(pfx))
        })
    })
}

/// Ceiling on one OAuth refresh round trip (connect through body). The
/// refresh lock's wait (`context::refresh_gate::REFRESH_LOCK_WAIT`) is sized to
/// outlast it, so a queued refresh never gives up on one about to finish.
pub const REFRESH_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// The provider refused a stored credential FOR GOOD: an OAuth refresh token
/// it revoked, a GitHub App installation that is gone or suspended, a deleted
/// or disabled service-account key, a rotated client secret, a changed Docker
/// Hub token. Retrying cannot help, only the user reconnecting the account
/// can, so every refresh and re-mint returns this type for such a refusal and
/// callers check for it with `anyhow::Error::is`. Every other failure (the
/// network, a 5xx, a rate limit, a clock out of step, an answer that cannot
/// be read, a setting only an admin can change) stays an opaque error and is
/// treated as transient.
#[derive(Debug)]
pub struct CredentialRevoked {
    /// What the provider answered (the status and its error code), for the
    /// gateway's log. Never a token, never shown to the agent.
    pub detail: String,
}

impl std::fmt::Display for CredentialRevoked {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "credential refused for good: {}", self.detail)
    }
}

impl std::error::Error for CredentialRevoked {}

/// Whose client a token request authenticates with: it decides what a
/// refused client means.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TokenClient {
    /// The platform's or a workspace's OAuth app (an OAuth refresh). A
    /// refused client is a configuration problem that a reconnect, which
    /// authenticates with the same app, cannot fix.
    App,
    /// The connection's own credential (a service-account key, a
    /// client-credentials pair). A refused client IS the dead credential.
    Connection,
}

/// A token endpoint's refusal (RFC 6749 section 5.2) as an error: a
/// [`CredentialRevoked`] when only a reconnect can fix it, an opaque error
/// otherwise. `what` names the exchange for the log (`"token refresh"`).
fn token_endpoint_error(
    what: &str,
    client: TokenClient,
    status: reqwest::StatusCode,
    body: &serde_json::Value,
) -> anyhow::Error {
    let error = body.get("error").and_then(|v| v.as_str());
    let description = body
        .get("error_description")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    // Only a code a standard or a known provider defines is named: any other
    // `error` is the provider's own text, which may be anything.
    let code = match error {
        None => "no error code",
        Some(code) if RFC6749_TOKEN_ERRORS.contains(&code) || REVOCATION_ERRORS.contains(&code) => {
            code
        }
        Some(_) => "a non-standard error code",
    };
    let detail = format!("{what} ({status}): {code}");
    if token_refusal_is_permanent(client, status, error, description) {
        anyhow::Error::new(CredentialRevoked { detail })
    } else {
        anyhow::anyhow!("{detail}")
    }
}

/// Whether a token endpoint's error means the stored credential itself is
/// dead (RFC 6749 section 5.2, plus the codes Google adds for a deleted or
/// disabled client), rather than a passing failure or a setting an admin
/// changes without a reconnect:
///
/// - `invalid_grant`: the refresh token or signing key is revoked, deleted or
///   expired. Except Google's clock-skew refusal ("…in a reasonable
///   timeframe. Check your 'iat' and 'exp' values"): the gateway's clock, not
///   the key, is wrong.
/// - `bad_refresh_token`: GitHub's `invalid_grant`, sent with HTTP 200.
/// - `invalid_client`, `deleted_client`, `disabled_client`, or a 401 whose
///   error is no RFC 6749 code at all (a bare 401, or Navan's
///   `{"error":"Unauthorized"}`): the client failed to authenticate. Dead
///   only when the client is the connection's own credential
///   ([`TokenClient::Connection`]).
///
/// `access_denied` and `unauthorized_client` are deliberately transient: at
/// a client-credentials or service-account endpoint they mean an IP access
/// list or a domain-wide delegation setting refused the request, which an
/// admin fixes and a reconnect does not.
fn token_refusal_is_permanent(
    client: TokenClient,
    status: reqwest::StatusCode,
    error: Option<&str>,
    description: &str,
) -> bool {
    let own_client = client == TokenClient::Connection;
    match error {
        Some("invalid_grant") => !description.contains("reasonable timeframe"),
        Some("bad_refresh_token") => true,
        Some("invalid_client" | "deleted_client" | "disabled_client") => own_client,
        Some(code) if RFC6749_TOKEN_ERRORS.contains(&code) => false,
        _ => own_client && status == reqwest::StatusCode::UNAUTHORIZED,
    }
}

/// The token-endpoint error codes RFC 6749 section 5.2 defines, plus
/// `access_denied` / `server_error` / `temporarily_unavailable` (section
/// 4.1.2.1 defines them for the authorization endpoint; token endpoints
/// return them too, e.g. MongoDB Atlas's IP access list refusal). Any other
/// `error` is a provider's own wording.
const RFC6749_TOKEN_ERRORS: &[&str] = &[
    "invalid_request",
    "invalid_client",
    "invalid_grant",
    "unauthorized_client",
    "unsupported_grant_type",
    "invalid_scope",
    "access_denied",
    "temporarily_unavailable",
    "server_error",
];

/// The codes beyond RFC 6749 that [`token_refusal_is_permanent`] reads.
const REVOCATION_ERRORS: &[&str] = &["bad_refresh_token", "deleted_client", "disabled_client"];

/// A token response's `expires_in`: a positive integer of seconds, sent as a
/// JSON number or, by some token endpoints, as a numeric string (`"300"`).
fn expires_in_secs(value: &serde_json::Value) -> Option<i64> {
    match value {
        serde_json::Value::Number(seconds) => seconds.as_i64(),
        serde_json::Value::String(seconds) => seconds.trim().parse().ok(),
        _ => None,
    }
    .filter(|seconds| *seconds > 0)
}

/// The body of a token endpoint's answer, or `Null` when it is not JSON (an
/// HTML error page from a proxy, an empty 401), so the status alone decides.
async fn token_endpoint_body(resp: reqwest::Response) -> serde_json::Value {
    resp.json().await.unwrap_or(serde_json::Value::Null)
}

/// The client a token refresh sends with. One to an endpoint the connection
/// chose (a tenant host, a declared URL) never follows a redirect, which
/// would carry the client secret and refresh token somewhere else. Every
/// lookup goes through `resolver` when one is given.
fn token_client(
    per_connection: bool,
    resolver: Option<std::sync::Arc<dyn reqwest::dns::Resolve>>,
) -> reqwest::Result<reqwest::Client> {
    let mut client = reqwest::Client::builder();
    if per_connection {
        client = client.redirect(reqwest::redirect::Policy::none());
    }
    if let Some(resolver) = resolver {
        client = client.dns_resolver2(resolver);
    }
    client.build()
}

/// Refresh an expired access token using the provider's token endpoint.
/// Returns (new_access_token, expires_at, optional_new_refresh_token).
///
/// Client credentials are resolved in order:
/// 1. Explicit `client_id`/`client_secret` (from BYOC AppConfig)
/// 2. Env vars from `RefreshConfig` (platform defaults)
///
/// `creds` is the connection's stored credentials: the endpoint is the
/// provider's own, an allowlisted `token_endpoint`, or,
/// for a per-account provider, built from the connection's validated host,
/// or, for a custom OAuth app, its validated declared token URL
/// (see [`RefreshConfig::endpoint_for_connection`]).
///
/// Bounded by [`REFRESH_REQUEST_TIMEOUT`]: callers hold a cross-instance lock
/// for the duration, so a provider that never answers must not hold it forever.
/// Tenant and declared endpoints never follow redirects. `resolver`, when
/// given, is the DNS resolver every lookup goes through: the gateway passes
/// its egress guard's, so a token URL whose name resolves to a private
/// address is refused and the checked address is the one dialed.
/// Providers with requested lifetimes
/// require a successful response, nonempty access and rotated refresh tokens,
/// and a positive integer expiry (defaulting to, and capped at, the requested
/// access lifetime). An optional token type must be Bearer. Tokens may not
/// have surrounding whitespace. Their expiry arithmetic is checked and errors
/// never include response secrets.
pub async fn refresh_access_token(
    config: &RefreshConfig,
    refresh_token: &str,
    byoc_client_id: Option<&str>,
    byoc_client_secret: Option<&str>,
    creds: &serde_json::Value,
    resolver: Option<std::sync::Arc<dyn reqwest::dns::Resolve>>,
) -> anyhow::Result<(String, i64, Option<String>)> {
    let token_url = config.endpoint_for_connection(creds).ok_or_else(|| {
        anyhow::anyhow!("connection has no valid account host for its token endpoint")
    })?;
    let client_id = match byoc_client_id {
        Some(id) => id.to_string(),
        None => std::env::var(config.client_id_env)
            .map_err(|_| anyhow::anyhow!("{} env var not set", config.client_id_env))?,
    };
    let client_secret = match byoc_client_secret {
        Some(secret) => secret.to_string(),
        None => std::env::var(config.client_secret_env)
            .map_err(|_| anyhow::anyhow!("{} env var not set", config.client_secret_env))?,
    };

    let mut req = token_client(config.endpoint.per_connection(), resolver)?
        .post(token_url)
        // RFC 6749 answers in JSON anyway. GitHub answers in a form unless asked.
        .header("accept", "application/json")
        .timeout(REFRESH_REQUEST_TIMEOUT);

    if matches!(config.client_auth, ClientCredentialMethod::BasicAuth) {
        let b64 = base64::engine::general_purpose::STANDARD;
        let encoded = b64.encode(format!("{client_id}:{client_secret}"));
        req = req.header("authorization", format!("Basic {encoded}"));
    }

    let req = match (&config.body_format, &config.client_auth) {
        (TokenBodyFormat::Form, ClientCredentialMethod::Body) => req.form(&[
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("refresh_token", refresh_token),
            ("grant_type", "refresh_token"),
        ]),
        (TokenBodyFormat::Json, ClientCredentialMethod::Body) => {
            let mut body = serde_json::json!({
                "client_id": client_id,
                "client_secret": client_secret,
                "refresh_token": refresh_token,
                "grant_type": "refresh_token",
            });
            if let Some(lifetimes) = config.requested_lifetimes {
                body["expires_in"] = lifetimes.access_secs.into();
                body["refresh_token_expires_in"] = lifetimes.refresh_secs.into();
            }
            req.json(&body)
        }
        (TokenBodyFormat::Form, ClientCredentialMethod::BasicAuth) => req.form(&[
            ("refresh_token", refresh_token),
            ("grant_type", "refresh_token"),
        ]),
        (TokenBodyFormat::Json, ClientCredentialMethod::BasicAuth) => {
            req.json(&serde_json::json!({
                "refresh_token": refresh_token,
                "grant_type": "refresh_token",
            }))
        }
    };
    let resp = req.send().await.map_err(|error| {
        if config.endpoint.per_connection() || config.requested_lifetimes.is_some() {
            anyhow::anyhow!("refresh request failed")
        } else {
            anyhow::anyhow!("refresh request failed: {error}")
        }
    })?;

    let status = resp.status();
    let body = token_endpoint_body(resp).await;

    // Expiring, rotating providers must not turn malformed or error replies
    // into a successful credential update. Never echo their response secrets.
    if let Some(lifetimes) = config.requested_lifetimes {
        let invalid =
            || anyhow::anyhow!("token refresh returned an invalid rotating token response");
        if !status.is_success() {
            let code = body.get("error").and_then(serde_json::Value::as_str);
            let description = body
                .get("error_description")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            if status.is_client_error()
                && token_refusal_is_permanent(TokenClient::App, status, code, description)
            {
                return Err(anyhow::Error::new(CredentialRevoked {
                    detail: format!("token refresh ({status}): invalid_grant"),
                }));
            }
            return Err(invalid());
        }
        if let Some(kind) = body.get("token_type") {
            if !kind
                .as_str()
                .is_some_and(|kind| kind.eq_ignore_ascii_case("bearer"))
            {
                return Err(invalid());
            }
        }
        let access = body
            .get("access_token")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty() && value.trim() == *value)
            .ok_or_else(invalid)?;
        let rotated = body
            .get("refresh_token")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty() && value.trim() == *value && *value != refresh_token)
            .ok_or_else(invalid)?;
        let lifetime = match body.get("expires_in") {
            None => lifetimes.access_secs,
            Some(value) => value
                .as_i64()
                .filter(|seconds| *seconds > 0)
                .ok_or_else(invalid)?,
        };
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| invalid())?
            .as_secs();
        let expiry = i64::try_from(now)
            .ok()
            .and_then(|now| {
                now.checked_add(config.trusted_lifetime(lifetime.min(lifetimes.access_secs)))
            })
            .ok_or_else(invalid)?;
        return Ok((access.to_string(), expiry, Some(rotated.to_string())));
    }

    let access_token = body
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| token_endpoint_error("token refresh", TokenClient::App, status, &body))?
        .to_string();

    let new_refresh_token = body
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let expires_in = config.trusted_lifetime(
        body.get("expires_in")
            .and_then(expires_in_secs)
            .unwrap_or(3600),
    );

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock before UNIX epoch")
        .as_secs() as i64;

    Ok((access_token, now + expires_in, new_refresh_token))
}

#[derive(serde::Serialize)]
struct ServiceAccountClaims<'a> {
    iss: &'a str,
    sub: &'a str,
    aud: &'static str,
    scope: &'static str,
    iat: i64,
    exp: i64,
}

/// Refresh an access token using a Google service account private key.
/// Signs a JWT with RS256, then exchanges it at Google's token endpoint
/// using the `urn:ietf:params:oauth:grant-type:jwt-bearer` grant type.
pub async fn refresh_via_service_account(
    private_key_pem: &str,
    client_email: &str,
) -> anyhow::Result<(String, i64)> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock before UNIX epoch")
        .as_secs() as i64;

    let claims = ServiceAccountClaims {
        iss: client_email,
        sub: client_email,
        aud: "https://oauth2.googleapis.com/token",
        scope: "https://www.googleapis.com/auth/cloud-platform",
        iat: now,
        exp: now + 3600,
    };

    let key = jsonwebtoken::EncodingKey::from_rsa_pem(private_key_pem.as_bytes())
        .map_err(|e| anyhow::anyhow!("invalid RSA private key: {e}"))?;

    let assertion = jsonwebtoken::encode(
        &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::RS256),
        &claims,
        &key,
    )
    .map_err(|e| anyhow::anyhow!("JWT signing failed: {e}"))?;

    let resp = reqwest::Client::new()
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
            ("assertion", assertion.as_str()),
        ])
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("service account token request failed: {e}"))?;

    let status = resp.status();
    let body = token_endpoint_body(resp).await;

    let access_token = body
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            token_endpoint_error(
                "service account token exchange",
                TokenClient::Connection,
                status,
                &body,
            )
        })?
        .to_string();

    let expires_in = body
        .get("expires_in")
        .and_then(|v| v.as_i64())
        .unwrap_or(3600);

    Ok((access_token, now + expires_in))
}

/// Refresh an access token using the OAuth 2.0 client_credentials grant.
/// Used by providers like MongoDB Atlas Service Accounts that store a
/// client_id/client_secret pair and exchange them for short-lived Bearer tokens.
pub async fn refresh_via_client_credentials(
    token_url: &str,
    client_id: &str,
    client_secret: &str,
) -> anyhow::Result<(String, i64)> {
    let b64 = base64::engine::general_purpose::STANDARD;
    let mut cred_buf = String::with_capacity(client_id.len() + 1 + client_secret.len());
    cred_buf.push_str(client_id);
    cred_buf.push(':');
    cred_buf.push_str(client_secret);
    let encoded = b64.encode(&cred_buf);

    let resp = reqwest::Client::new()
        .post(token_url)
        .header("Authorization", format!("Basic {encoded}"))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Accept", "application/json")
        .body("grant_type=client_credentials")
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("client_credentials token request failed: {e}"))?;

    let status = resp.status();
    let body = token_endpoint_body(resp).await;

    let access_token = body
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            token_endpoint_error(
                "client_credentials token exchange",
                TokenClient::Connection,
                status,
                &body,
            )
        })?
        .to_string();

    let expires_in = body
        .get("expires_in")
        .and_then(|v| v.as_i64())
        .unwrap_or(3600);

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock before UNIX epoch")
        .as_secs() as i64;

    Ok((access_token, now + expires_in))
}

/// Refresh an access token for a GitHub App installation.
/// Signs a JWT with RS256 using the app's private key, then exchanges it for
/// a short-lived installation access token (1h TTL).
pub async fn refresh_github_app_token(
    private_key_pem: &str,
    app_id: &str,
    installation_id: &str,
    repositories: Option<&[String]>,
) -> anyhow::Result<(String, i64)> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock before UNIX epoch")
        .as_secs() as i64;

    #[derive(serde::Serialize)]
    struct Claims {
        iss: String,
        iat: i64,
        exp: i64,
    }

    let claims = Claims {
        iss: app_id.to_string(),
        iat: now - 60,
        exp: now + 600,
    };

    let key = jsonwebtoken::EncodingKey::from_rsa_pem(private_key_pem.as_bytes())
        .map_err(|e| anyhow::anyhow!("invalid GitHub App private key: {e}"))?;

    let jwt = jsonwebtoken::encode(
        &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::RS256),
        &claims,
        &key,
    )
    .map_err(|e| anyhow::anyhow!("GitHub App JWT signing failed: {e}"))?;

    let mut req = reqwest::Client::new()
        .post(format!(
            "https://api.github.com/app/installations/{installation_id}/access_tokens"
        ))
        .header("Authorization", format!("Bearer {jwt}"))
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header("User-Agent", "onecli-gateway");

    if let Some(repos) = repositories {
        let bare_names: Vec<&str> = repos
            .iter()
            .map(|r| r.rsplit('/').next().unwrap_or(r.as_str()))
            .collect();
        req = req.json(&serde_json::json!({ "repositories": bare_names }));
    }

    let resp = req
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("GitHub App token request failed: {e}"))?;

    let status = resp.status();
    if !status.is_success() {
        // GitHub's error is JSON with a `message`; only that is kept (for
        // the classification and the log), never an arbitrary body.
        let message = resp
            .json::<serde_json::Value>()
            .await
            .ok()
            .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(str::to_owned))
            .unwrap_or_default();
        let detail = format!("GitHub App token exchange ({status}): {message}");
        if github_mint_refusal_is_permanent(status, &message) {
            return Err(anyhow::Error::new(CredentialRevoked { detail }));
        }
        return Err(anyhow::anyhow!("{detail}"));
    }

    let body: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| anyhow::anyhow!("GitHub App token response parse failed: {e}"))?;

    let token = body
        .get("token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("GitHub App token response missing 'token' field"))?
        .to_string();

    let expires_at_str = body
        .get("expires_at")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("GitHub App token response missing 'expires_at' field"))?;

    let expires_at = time::OffsetDateTime::parse(
        expires_at_str,
        &time::format_description::well_known::Rfc3339,
    )
    .map_err(|e| anyhow::anyhow!("failed to parse expires_at '{expires_at_str}': {e}"))?
    .unix_timestamp();

    Ok((token, expires_at))
}

/// A GitHub App connection's own repository pin (`credentials.repositories`),
/// set when the connection was built on an installation shared inside the org.
#[derive(Debug, PartialEq, Eq)]
pub enum PinnedRepos {
    /// No pin: the connection holds the installation's whole grant.
    Unpinned,
    /// Tokens must be minted for exactly these repos (`owner/name`).
    Pinned(Vec<String>),
    /// A pin that names nothing. Never mint: GitHub reads an absent list as
    /// "every repo", so this must fail closed.
    Empty,
}

pub fn github_app_pinned_repositories(creds: &serde_json::Value) -> PinnedRepos {
    let Some(value) = creds.get("repositories") else {
        return PinnedRepos::Unpinned;
    };
    if value.is_null() {
        return PinnedRepos::Unpinned;
    }
    let repos: Vec<String> = value
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    if repos.is_empty() {
        PinnedRepos::Empty
    } else {
        PinnedRepos::Pinned(repos)
    }
}

/// Whether GitHub's refusal to mint an installation token (`message` is its
/// error message) means the connection is dead, per the endpoint's documented
/// answers (`401`, `403`, `404`, `422`):
///
/// - `404`: the installation is gone (uninstalled, or the app reinstalled
///   under a new id).
/// - `401`: the app's key no longer authenticates (rotated or deleted, or the
///   app itself deleted). Except the JWT's `exp` / `iat` claim refused: the
///   gateway's clock is out of step with GitHub's, which a reconnect cannot
///   fix (Octokit retries exactly these).
/// - `403`: only a suspended installation. Every other 403 here is a primary
///   or secondary rate limit, which GitHub asks callers to wait out.
///
/// Anything else (`422` for a repository the installation cannot reach, a
/// `429`, a `5xx`) is transient.
fn github_mint_refusal_is_permanent(status: reqwest::StatusCode, message: &str) -> bool {
    match status.as_u16() {
        404 => true,
        401 => !message.contains("claim ('exp')") && !message.contains("claim ('iat')"),
        403 => message.to_ascii_lowercase().contains("suspended"),
        _ => false,
    }
}

/// Attempt to refresh credentials for a known credential type.
/// Returns `None` if the type is not recognized (falls through to standard OAuth refresh).
/// A refusal the user must fix carries [`CredentialRevoked`].
pub async fn try_refresh_credentials(
    cred_type: &str,
    creds: &serde_json::Value,
    _access_limit: Option<&serde_json::Value>,
) -> Option<anyhow::Result<(String, i64)>> {
    match cred_type {
        "github_app" => {
            let pk = creds.get("private_key").and_then(|v| v.as_str());
            let aid = creds.get("app_id").and_then(|v| v.as_str());
            let iid = creds.get("installation_id").and_then(|v| v.as_str());
            let (Some(pk), Some(aid), Some(iid)) = (pk, aid, iid) else {
                return Some(Err(anyhow::anyhow!(
                    "GitHub App credentials incomplete, cannot refresh"
                )));
            };
            // A connection built on a shared installation pins its repo subset
            // in the credentials: every refresh must stay inside it.
            match github_app_pinned_repositories(creds) {
                PinnedRepos::Unpinned => Some(refresh_github_app_token(pk, aid, iid, None).await),
                PinnedRepos::Pinned(repos) => {
                    Some(refresh_github_app_token(pk, aid, iid, Some(&repos)).await)
                }
                PinnedRepos::Empty => Some(Err(anyhow::anyhow!(
                    "GitHub App connection pins an empty repository list; refusing to mint an unscoped token"
                ))),
            }
        }
        "service_account" => {
            let pk = creds.get("private_key").and_then(|v| v.as_str());
            let email = creds.get("client_email").and_then(|v| v.as_str());
            let (Some(pk), Some(email)) = (pk, email) else {
                return Some(Err(anyhow::anyhow!(
                    "service account credentials incomplete, cannot refresh"
                )));
            };
            Some(refresh_via_service_account(pk, email).await)
        }
        "client_credentials" => {
            let id = creds.get("client_id").and_then(|v| v.as_str());
            let secret = creds.get("client_secret").and_then(|v| v.as_str());
            let url = creds.get("token_url").and_then(|v| v.as_str());
            let (Some(id), Some(secret), Some(url)) = (id, secret, url) else {
                return Some(Err(anyhow::anyhow!(
                    "client_credentials incomplete, cannot refresh"
                )));
            };
            Some(refresh_via_client_credentials(url, id, secret).await)
        }
        "docker_hub" => {
            let username = creds.get("username").and_then(|v| v.as_str());
            let password = creds.get("password").and_then(|v| v.as_str());
            let (Some(username), Some(password)) = (username, password) else {
                return Some(Err(anyhow::anyhow!(
                    "Docker Hub credentials incomplete, cannot refresh"
                )));
            };
            Some(refresh_docker_hub_token(DOCKER_HUB_TOKEN_URL, username, password).await)
        }
        _ => None,
    }
}

/// Docker Hub's "Create access token" endpoint: exchanges a username and a
/// personal access token (or password) for a short-lived bearer JWT. Replaces
/// the deprecated `/v2/users/login`.
const DOCKER_HUB_TOKEN_URL: &str = "https://hub.docker.com/v2/auth/token";

/// Mint a Docker Hub access token from the connection's username and
/// personal access token (stored as `password`). The endpoint documents one
/// refusal, `401` (the token was revoked or the password changed), which
/// only a reconnect fixes. Anything else (a 429, a 5xx) is transient.
async fn refresh_docker_hub_token(
    token_url: &str,
    username: &str,
    secret: &str,
) -> anyhow::Result<(String, i64)> {
    let resp = reqwest::Client::new()
        .post(token_url)
        .json(&serde_json::json!({
            "identifier": username,
            "secret": secret,
        }))
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("Docker Hub token request failed: {e}"))?;

    let status = resp.status();
    if !status.is_success() {
        let detail = format!("Docker Hub token exchange ({status})");
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(anyhow::Error::new(CredentialRevoked { detail }));
        }
        return Err(anyhow::anyhow!("{detail}"));
    }

    let body: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| anyhow::anyhow!("Docker Hub token response parse failed: {e}"))?;

    let token = body
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("Docker Hub token response missing 'access_token'"))?
        .to_string();

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock before UNIX epoch")
        .as_secs() as i64;

    let expires_at = parse_jwt_exp(&token)
        .map(|exp| exp - 60)
        .unwrap_or(now + 3600);

    Ok((token, expires_at))
}

// ── Tests ──────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// An unsigned JWT for `payload` (a JSON object), built at run time so no
    /// literal token sits in the source. The signature is a fixed placeholder:
    /// the code under test only reads the payload.
    fn test_jwt(payload: &str) -> String {
        let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
        format!(
            "{}.{}.c2ln",
            b64.encode(r#"{"alg":"HS256"}"#),
            b64.encode(payload)
        )
    }

    #[test]
    fn github_app_pin_absent_null_or_listed() {
        use serde_json::json;
        assert_eq!(
            github_app_pinned_repositories(&json!({ "installation_id": "1" })),
            PinnedRepos::Unpinned
        );
        assert_eq!(
            github_app_pinned_repositories(&json!({ "repositories": null })),
            PinnedRepos::Unpinned
        );
        assert_eq!(
            github_app_pinned_repositories(&json!({ "repositories": ["o/a", " o/b "] })),
            PinnedRepos::Pinned(vec!["o/a".into(), "o/b".into()])
        );
    }

    #[test]
    fn github_app_pin_that_names_nothing_fails_closed() {
        use serde_json::json;
        // Each of these would mint a token for EVERY repo if read as "no pin".
        for v in [
            json!([]),
            json!([""]),
            json!("o/a"),
            json!({}),
            json!([1, 2]),
        ] {
            assert_eq!(
                github_app_pinned_repositories(&json!({ "repositories": v })),
                PinnedRepos::Empty
            );
        }
    }

    #[tokio::test]
    async fn empty_pin_refuses_to_refresh() {
        let creds = serde_json::json!({
            "type": "github_app",
            "private_key": "x",
            "app_id": "1",
            "installation_id": "2",
            "repositories": []
        });
        let result = try_refresh_credentials("github_app", &creds, None).await;
        assert!(matches!(result, Some(Err(_))));
    }

    #[test]
    fn config_keys_put_the_app_before_its_vendor_group() {
        assert_eq!(config_keys_for("gmail"), vec!["gmail", "google"]);
        assert_eq!(config_keys_for("jira"), vec!["jira", "atlassian"]);
        assert_eq!(
            config_keys_for("outlook-mail"),
            vec!["outlook-mail", "microsoft"]
        );
        assert_eq!(config_keys_for("github"), vec!["github"]);
    }

    #[test]
    fn vertex_ai_shares_google_refresh_but_not_the_byoc_group() {
        assert_eq!(oauth_client_group("vertex-ai"), None);
    }

    #[test]
    fn every_oauth_client_group_member_is_a_registered_provider() {
        for (group, members) in OAUTH_CLIENT_GROUPS {
            for member in *members {
                assert!(
                    all_providers().any(|p| p.provider == *member),
                    "{group} member {member} is not a registered provider"
                );
            }
        }
    }

    #[test]
    fn providers_for_known_hosts() {
        let github_hosts = [
            "api.github.com",
            "github.com",
            "raw.githubusercontent.com",
            "uploads.github.com",
        ];
        for host in github_hosts {
            let providers = providers_for_host(host);
            assert!(
                providers.contains(&"github"),
                "{host}: expected github provider"
            );
            assert!(
                providers.contains(&GITHUB_APP_PROVIDER),
                "{host}: expected github-app provider"
            );
        }
    }

    #[test]
    fn a_gist_is_reached_with_a_persons_account_only() {
        let providers = providers_for_host("gist.github.com");
        assert!(providers.contains(&GITHUB_PROVIDER));
        assert!(!providers.contains(&GITHUB_APP_PROVIDER));
    }

    #[test]
    fn providers_for_unknown_host() {
        assert!(providers_for_host("api.openai.com").is_empty());
        assert!(providers_for_host("example.com").is_empty());
    }

    #[test]
    fn providers_for_googleapis_hosts() {
        assert_eq!(providers_for_host("gmail.googleapis.com"), vec!["gmail"]);
        // www.googleapis.com is shared — Gmail, Calendar, Drive, YouTube, and Search Console use path prefixes
        let www = providers_for_host("www.googleapis.com");
        assert!(www.contains(&"gmail"));
        assert!(www.contains(&"google-calendar"));
        assert!(www.contains(&"google-drive"));
        assert!(www.contains(&"youtube"));
        assert!(www.contains(&"google-search-console"));
    }

    #[test]
    fn path_pattern_scopes_shared_host() {
        // Providers on www.googleapis.com get path-scoped patterns
        assert_eq!(path_pattern_for("gmail", "www.googleapis.com"), "/gmail/*");
        assert_eq!(
            path_pattern_for("google-calendar", "www.googleapis.com"),
            "/calendar/*"
        );
        assert_eq!(
            path_pattern_for("google-drive", "www.googleapis.com"),
            "/drive/*"
        );
        // Dedicated subdomains use wildcard
        assert_eq!(path_pattern_for("gmail", "gmail.googleapis.com"), "*");
        assert_eq!(path_pattern_for("github", "api.github.com"), "*");
    }

    #[test]
    fn github_api_uses_bearer() {
        let injections = build_app_injections("github", "api.github.com", "ghp_test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer ghp_test123".to_string().into(),
            }
        );
    }

    #[test]
    fn github_oauth_refresh_uses_github_token_endpoint_and_json_client_auth() {
        let config = refresh_config("github").expect("github should have refresh config");
        assert_eq!(
            config
                .endpoint_for_connection(&serde_json::json!({}))
                .as_deref(),
            Some("https://github.com/login/oauth/access_token")
        );
        assert!(matches!(config.body_format, TokenBodyFormat::Json));
        assert!(matches!(config.client_auth, ClientCredentialMethod::Body));
        assert_eq!(config.client_id_env, "GITHUB_CLIENT_ID");
        assert_eq!(config.client_secret_env, "GITHUB_CLIENT_SECRET");
    }

    /// A refresh against GitHub's token endpoint as it answers (probed live):
    /// in JSON only when the request accepts it, a form otherwise, and with
    /// HTTP 200 even for a refusal.
    async fn local_github_refresh(
        json: &'static str,
    ) -> (
        anyhow::Result<(String, i64, Option<String>)>,
        std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    ) {
        let (url, seen) = stub_endpoint_answering(move |head| {
            let accepts_json = head.lines().any(|line| {
                let line = line.to_ascii_lowercase();
                line.starts_with("accept:") && line.contains("application/json")
            });
            if accepts_json {
                (200, "application/json", json)
            } else {
                (
                    200,
                    "application/x-www-form-urlencoded",
                    "access_token=ghu_new&token_type=bearer",
                )
            }
        })
        .await;
        let config = RefreshConfig {
            endpoint: TokenEndpoint::Fixed {
                url: Box::leak(url.into_boxed_str()),
                alternates: &[],
            },
            ..GITHUB_REFRESH
        };
        (
            refresh_access_token(
                &config,
                "ghr_old",
                Some("client"),
                Some("secret"),
                &serde_json::json!({}),
                None,
            )
            .await,
            seen,
        )
    }

    /// The refresh asks for JSON (GitHub's form answer would not parse) and
    /// returns the new token, its eight hours and the rotated refresh token.
    #[tokio::test]
    async fn github_refresh_asks_for_json_and_returns_the_rotated_pair() {
        let before = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let (result, seen) = local_github_refresh(
            r#"{"access_token":"ghu_new","expires_in":28800,"refresh_token":"ghr_new","refresh_token_expires_in":15897600,"token_type":"bearer","scope":""}"#,
        )
        .await;
        let (access, expires, rotated) = result.expect("refreshed");
        assert_eq!(access, "ghu_new");
        assert!((before + 28_800..=before + 28_805).contains(&expires));
        assert_eq!(rotated.as_deref(), Some("ghr_new"));
        let sent: serde_json::Value =
            serde_json::from_str(&seen.lock().expect("lock")[0]).expect("json body");
        assert_eq!(
            sent,
            serde_json::json!({"client_id":"client", "client_secret":"secret", "grant_type":"refresh_token", "refresh_token":"ghr_old"})
        );
    }

    /// GitHub's refusals, as it sends them: a dead refresh token (revoked or
    /// expired) needs a reconnect, a wrong client secret is the admin's to fix.
    #[tokio::test]
    async fn a_github_refresh_refusal_needs_a_reconnect_only_for_a_dead_refresh_token() {
        for (body, revoked) in [
            (
                r#"{"error":"bad_refresh_token","error_description":"The refresh token passed is incorrect or expired.","error_uri":"https://docs.github.com/apps/managing-oauth-apps/troubleshooting-oauth-app-access-token-request-errors/#bad-verification-code"}"#,
                true,
            ),
            (
                r#"{"error":"incorrect_client_credentials","error_description":"The client_id and/or client_secret passed are incorrect.","error_uri":"https://docs.github.com/apps/managing-oauth-apps/troubleshooting-oauth-app-access-token-request-errors/#incorrect-client-credentials"}"#,
                false,
            ),
        ] {
            let error = local_github_refresh(body).await.0.expect_err(body);
            assert_eq!(is_revoked(&error), revoked, "{body}");
        }
    }

    #[test]
    fn github_git_uses_basic() {
        let injections = build_app_injections("github", "github.com", "ghp_test123");
        assert_eq!(injections.len(), 1);
        match &injections[0] {
            Injection::SetHeader { name, value } => {
                assert_eq!(name, "authorization");
                assert!(value.expose().starts_with("Basic "));
                // Decode and verify
                let b64 = base64::engine::general_purpose::STANDARD;
                let encoded = &value.expose()["Basic ".len()..];
                let decoded = String::from_utf8(b64.decode(encoded).unwrap()).unwrap();
                assert_eq!(decoded, "x-access-token:ghp_test123");
            }
            _ => panic!("expected SetHeader"),
        }
    }

    #[test]
    fn github_raw_uses_bearer() {
        let injections = build_app_injections("github", "raw.githubusercontent.com", "ghp_test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer ghp_test123".to_string().into(),
            }
        );
    }

    // ── Gmail ─────────────────────────────────────────────────────────

    #[test]
    fn gmail_api_uses_bearer() {
        let injections = build_app_injections("gmail", "gmail.googleapis.com", "ya29.test");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer ya29.test".to_string().into(),
            }
        );
    }

    #[test]
    fn gmail_matches_www_googleapis() {
        // Gmail claims www.googleapis.com (with /gmail/ path prefix)
        let injections = build_app_injections("gmail", "www.googleapis.com", "ya29.test");
        assert_eq!(injections.len(), 1);
    }

    // ── Google Calendar ──────────────────────────────────────────────

    #[test]
    fn google_calendar_www_api_uses_bearer() {
        let injections =
            build_app_injections("google-calendar", "www.googleapis.com", "ya29.cal_test");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer ya29.cal_test".to_string().into(),
            }
        );
    }

    #[test]
    fn google_calendar_produces_two_injection_rules() {
        let rules =
            build_app_injection_rules("google-calendar", "www.googleapis.com", "ya29.cal_test");
        assert_eq!(
            rules.len(),
            2,
            "expected two rules for Calendar on www.googleapis.com"
        );

        let patterns: Vec<&str> = rules.iter().map(|(p, _)| p.as_str()).collect();
        assert!(patterns.contains(&"/calendar/*"));
        assert!(patterns.contains(&"/batch/calendar/*"));
    }

    // ── Google Drive ──────────────────────────────────────────────────

    #[test]
    fn google_drive_produces_three_injection_rules() {
        let rules =
            build_app_injection_rules("google-drive", "www.googleapis.com", "ya29.drive_test");
        assert_eq!(
            rules.len(),
            3,
            "expected three rules for Drive on www.googleapis.com"
        );

        let patterns: Vec<&str> = rules.iter().map(|(p, _)| p.as_str()).collect();
        assert!(patterns.contains(&"/drive/*"));
        assert!(patterns.contains(&"/upload/drive/*"));
        assert!(patterns.contains(&"/batch/drive/*"));

        for (_, injections) in &rules {
            assert_eq!(injections.len(), 1);
            assert_eq!(
                injections[0],
                Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: "Bearer ya29.drive_test".to_string().into(),
                }
            );
        }
    }

    // ── Google Workspace apps (dedicated subdomains) ──────────────────

    #[test]
    fn providers_for_google_workspace_hosts() {
        assert_eq!(
            providers_for_host("people.googleapis.com"),
            vec!["google-contacts"]
        );
        assert_eq!(
            providers_for_host("docs.googleapis.com"),
            vec!["google-docs"]
        );
        assert_eq!(
            providers_for_host("sheets.googleapis.com"),
            vec!["google-sheets"]
        );
        assert_eq!(
            providers_for_host("slides.googleapis.com"),
            vec!["google-slides"]
        );
        assert_eq!(
            providers_for_host("tasks.googleapis.com"),
            vec!["google-tasks"]
        );
        assert_eq!(
            providers_for_host("keep.googleapis.com"),
            vec!["google-keep"]
        );
        assert_eq!(
            providers_for_host("forms.googleapis.com"),
            vec!["google-forms"]
        );
        assert_eq!(
            providers_for_host("classroom.googleapis.com"),
            vec!["google-classroom"]
        );
        assert_eq!(
            providers_for_host("admin.googleapis.com"),
            vec!["google-admin"]
        );
        assert_eq!(
            providers_for_host("analyticsdata.googleapis.com"),
            vec!["google-analytics"]
        );
        assert_eq!(
            providers_for_host("searchconsole.googleapis.com"),
            vec!["google-search-console"]
        );
        assert_eq!(
            providers_for_host("meet.googleapis.com"),
            vec!["google-meet"]
        );
        assert_eq!(
            providers_for_host("photoslibrary.googleapis.com"),
            vec!["google-photos"]
        );
    }

    // ── Google Search Console ────────────────────────────────────────

    #[test]
    fn google_search_console_path_disambiguation() {
        let result = provider_for_host_and_path(
            "www.googleapis.com",
            "/webmasters/v3/sites/sc-domain:onecli.sh/searchAnalytics/query",
        );
        assert_eq!(
            result,
            Some(("google-search-console", "Google Search Console"))
        );
    }

    #[test]
    fn google_search_console_produces_two_injection_rules() {
        let rules = build_app_injection_rules(
            "google-search-console",
            "www.googleapis.com",
            "ya29.gsc_test",
        );
        assert_eq!(
            rules.len(),
            1,
            "expected one rule for Search Console on www.googleapis.com"
        );

        let (pattern, injections) = &rules[0];
        assert_eq!(pattern, "/webmasters/*");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer ya29.gsc_test".to_string().into(),
            }
        );
    }

    #[test]
    fn google_refresh_uses_form_body_format() {
        let config = refresh_config("gmail").expect("gmail should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
    }

    #[test]
    fn google_workspace_apps_use_bearer() {
        let hosts = [
            ("google-contacts", "people.googleapis.com"),
            ("google-docs", "docs.googleapis.com"),
            ("google-sheets", "sheets.googleapis.com"),
            ("google-slides", "slides.googleapis.com"),
            ("google-tasks", "tasks.googleapis.com"),
            ("google-keep", "keep.googleapis.com"),
            ("google-forms", "forms.googleapis.com"),
            ("google-classroom", "classroom.googleapis.com"),
            ("google-admin", "admin.googleapis.com"),
            ("google-analytics", "analyticsdata.googleapis.com"),
            ("google-search-console", "searchconsole.googleapis.com"),
            ("google-meet", "meet.googleapis.com"),
            ("google-photos", "photoslibrary.googleapis.com"),
        ];
        for (provider, host) in &hosts {
            let injections = build_app_injections(provider, host, "ya29.test");
            assert_eq!(
                injections.len(),
                1,
                "{provider} on {host} should produce one injection"
            );
            assert_eq!(
                injections[0],
                Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: "Bearer ya29.test".to_string().into(),
                },
                "{provider} on {host} should use Bearer auth"
            );
        }
    }

    // ── Atlassian (Jira + Confluence) ───────────────────────────────

    #[test]
    fn providers_for_atlassian_host() {
        let providers = providers_for_host("api.atlassian.com");
        assert!(providers.contains(&"jira"));
        assert!(providers.contains(&"confluence"));
    }

    #[test]
    fn atlassian_net_tenant_host_no_longer_matches() {
        let providers = providers_for_host("mysite.atlassian.net");
        assert!(
            providers.is_empty(),
            "*.atlassian.net should not match any provider (deprecated)"
        );
    }

    #[test]
    fn atlassian_net_tenant_host_produces_no_injections() {
        let injections = build_app_injections("jira", "mysite.atlassian.net", "eyJ0eXAi.test");
        assert!(
            injections.is_empty(),
            "*.atlassian.net should produce no injections (deprecated)"
        );
    }

    #[test]
    fn jira_path_disambiguation() {
        let result =
            provider_for_host_and_path("api.atlassian.com", "/ex/jira/11223344/rest/api/3/issue");
        assert_eq!(result, Some(("jira", "Jira")));
    }

    #[test]
    fn confluence_path_disambiguation() {
        let result = provider_for_host_and_path(
            "api.atlassian.com",
            "/ex/confluence/11223344/rest/api/v3/content",
        );
        assert_eq!(result, Some(("confluence", "Confluence")));
    }

    #[test]
    fn jira_api_uses_bearer() {
        let injections = build_app_injections("jira", "api.atlassian.com", "eyJ0eXAi.test");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer eyJ0eXAi.test".to_string().into(),
            }
        );
    }

    #[test]
    fn confluence_api_uses_bearer() {
        let injections = build_app_injections("confluence", "api.atlassian.com", "eyJ0eXAi.test");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer eyJ0eXAi.test".to_string().into(),
            }
        );
    }

    #[test]
    fn atlassian_refresh_uses_json_body_format() {
        let config = refresh_config("jira").expect("jira should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Json));

        let config = refresh_config("confluence").expect("confluence should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Json));
    }

    // ── YouTube ───────────────────────────────────────────────────────

    #[test]
    fn youtube_matches_www_googleapis() {
        let www = providers_for_host("www.googleapis.com");
        assert!(www.contains(&"youtube"));
    }

    #[test]
    fn youtube_path_disambiguation() {
        let result = provider_for_host_and_path("www.googleapis.com", "/youtube/v3/playlists");
        assert_eq!(result, Some(("youtube", "YouTube")));
    }

    #[test]
    fn youtube_produces_three_injection_rules() {
        let rules = build_app_injection_rules("youtube", "www.googleapis.com", "ya29.yt_test");
        assert_eq!(
            rules.len(),
            3,
            "expected three rules for YouTube on www.googleapis.com"
        );

        let patterns: Vec<&str> = rules.iter().map(|(p, _)| p.as_str()).collect();
        assert!(patterns.contains(&"/youtube/*"));
        assert!(patterns.contains(&"/upload/youtube/*"));
        assert!(patterns.contains(&"/batch/youtube/*"));

        for (_, injections) in &rules {
            assert_eq!(injections.len(), 1);
            assert_eq!(
                injections[0],
                Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: "Bearer ya29.yt_test".to_string().into(),
                }
            );
        }
    }

    // ── Todoist ───────────────────────────────────────────────────────

    #[test]
    fn providers_for_todoist_host() {
        assert_eq!(providers_for_host("api.todoist.com"), vec!["todoist"]);
    }

    #[test]
    fn provider_for_host_todoist() {
        let result = provider_for_host("api.todoist.com");
        assert_eq!(result, Some(("todoist", "Todoist")));
    }

    #[test]
    fn todoist_api_uses_bearer() {
        let injections = build_app_injections("todoist", "api.todoist.com", "test_token_abc");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer test_token_abc".to_string().into(),
            }
        );
    }

    #[test]
    fn todoist_refresh_uses_form_body_format() {
        let config = refresh_config("todoist").expect("todoist should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
    }

    // ── Stripe ────────────────────────────────────────────────────────

    #[test]
    fn provider_for_host_stripe() {
        let result = provider_for_host("api.stripe.com");
        assert_eq!(result, Some(("stripe", "Stripe")));
    }

    #[test]
    fn stripe_api_uses_bearer() {
        let injections = build_app_injections("stripe", "api.stripe.com", "rk_test_fixture");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer rk_test_fixture".to_string().into(),
            }
        );
    }

    #[test]
    fn stripe_files_host_also_uses_bearer() {
        // The Files API lives on its own upload host and takes the same key.
        let injections = build_app_injections("stripe", "files.stripe.com", "rk_live_test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer rk_live_test123".to_string().into(),
            }
        );
    }

    #[test]
    fn stripe_browser_facing_hosts_get_no_credentials() {
        // Only the two API hosts are registered. Stripe's browser-facing hosts
        // must never receive the secret key, and a lookalike suffix registered
        // by someone else must never match either.
        for host in [
            "dashboard.stripe.com",
            "checkout.stripe.com",
            "js.stripe.com",
            "connect.stripe.com",
            "stripe.com",
            "api.stripe.com.evil.example",
            "evilapi.stripe.com",
        ] {
            assert!(
                providers_for_host(host).is_empty(),
                "host {host} must not resolve to the stripe provider"
            );
        }
    }

    #[test]
    fn stripe_needs_access_token() {
        assert!(needs_access_token("stripe"));
    }

    #[test]
    fn stripe_has_no_refresh_config() {
        // API keys don't expire — there is no refresh flow to run.
        assert!(refresh_config("stripe").is_none());
    }

    // ── Vercel ────────────────────────────────────────────────────────

    #[test]
    fn provider_for_host_vercel() {
        let result = provider_for_host("api.vercel.com");
        assert_eq!(result, Some(("vercel", "Vercel")));
    }

    #[test]
    fn vercel_api_uses_bearer() {
        let injections = build_app_injections("vercel", "api.vercel.com", "vca_test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer vca_test123".to_string().into(),
            }
        );
    }

    // ── Resend ────────────────────────────────────────────────────────

    #[test]
    fn providers_for_resend_host() {
        assert_eq!(providers_for_host("api.resend.com"), vec!["resend"]);
    }

    #[test]
    fn resend_api_uses_bearer() {
        let injections = build_app_injections("resend", "api.resend.com", "re_test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer re_test123".to_string().into(),
            }
        );
    }

    // ── Cloudflare ─────────────────────────────────────────────────────

    #[test]
    fn providers_for_cloudflare_host() {
        assert_eq!(providers_for_host("api.cloudflare.com"), vec!["cloudflare"]);
    }

    #[test]
    fn cloudflare_api_uses_bearer() {
        let injections = build_app_injections("cloudflare", "api.cloudflare.com", "cfut_test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer cfut_test123".to_string().into(),
            }
        );
    }

    // ── Notion ────────────────────────────────────────────────────────

    #[test]
    fn providers_for_notion_host() {
        assert_eq!(providers_for_host("api.notion.com"), vec!["notion"]);
    }

    #[test]
    fn provider_for_host_notion() {
        let result = provider_for_host("api.notion.com");
        assert_eq!(result, Some(("notion", "Notion")));
    }

    #[test]
    fn notion_api_uses_bearer() {
        let injections = build_app_injections("notion", "api.notion.com", "ntn_test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer ntn_test123".to_string().into(),
            }
        );
    }

    #[test]
    fn notion_refresh_uses_json_and_basic_auth() {
        let config = refresh_config("notion").expect("notion should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Json));
        assert!(matches!(
            config.client_auth,
            ClientCredentialMethod::BasicAuth
        ));
    }

    // ── AWS ──────────────────────────────────────────────────────────

    #[test]
    fn providers_for_aws_hosts() {
        let s3 = providers_for_host("s3.us-east-1.amazonaws.com");
        assert!(s3.contains(&"aws"), "expected aws provider for S3");

        let ec2 = providers_for_host("ec2.eu-west-1.amazonaws.com");
        assert!(ec2.contains(&"aws"), "expected aws provider for EC2");

        let lambda = providers_for_host("lambda.us-west-2.api.aws");
        assert!(lambda.contains(&"aws"), "expected aws provider for Lambda");
    }

    #[test]
    fn aws_no_false_positives() {
        assert!(providers_for_host("amazonaws.com").is_empty());
        assert!(providers_for_host("api.aws").is_empty());
    }

    #[test]
    fn aws_no_auth_header_injected() {
        let injections = build_app_injections("aws", "s3.us-east-1.amazonaws.com", "unused");
        assert!(
            injections.is_empty(),
            "AWS should not inject Authorization header"
        );
    }

    #[test]
    fn aws_credential_headers_defined() {
        let headers = credential_headers("aws");
        assert_eq!(headers.len(), 3);
        assert_eq!(headers[0].credential_field, "accessKeyId");
        assert_eq!(headers[0].header_name, "x-onecli-aws-access-key-id");
        assert_eq!(headers[1].credential_field, "secretAccessKey");
        assert_eq!(headers[1].header_name, "x-onecli-aws-secret-access-key");
        assert_eq!(headers[2].credential_field, "region");
        assert_eq!(headers[2].header_name, "x-onecli-aws-region");
    }

    #[test]
    fn aws_does_not_need_access_token() {
        assert!(!needs_access_token("aws"));
    }

    #[test]
    fn provider_for_host_aws() {
        let result = provider_for_host("s3.us-east-1.amazonaws.com");
        assert_eq!(result, Some(("aws", "AWS")));
    }

    #[test]
    fn finalizer_for_provider_aws() {
        assert_eq!(
            finalizer_for_provider("aws"),
            Some(RequestFinalizer::AwsSigV4)
        );
    }

    #[test]
    fn finalizer_for_provider_unknown() {
        assert_eq!(finalizer_for_provider("nonexistent"), None);
    }

    // ── MongoDB Atlas ─────────────────────────────────────────────────

    #[test]
    fn providers_for_mongodb_atlas_host() {
        assert_eq!(
            providers_for_host("cloud.mongodb.com"),
            vec!["mongodb-atlas"]
        );
    }

    #[test]
    fn provider_for_host_mongodb_atlas() {
        let result = provider_for_host("cloud.mongodb.com");
        assert_eq!(result, Some(("mongodb-atlas", "MongoDB Atlas")));
    }

    #[test]
    fn mongodb_atlas_api_uses_bearer() {
        let injections =
            build_app_injections("mongodb-atlas", "cloud.mongodb.com", "eyJtest.token");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer eyJtest.token".to_string().into(),
            }
        );
    }

    #[test]
    fn mongodb_atlas_has_no_refresh_config() {
        assert!(refresh_config("mongodb-atlas").is_none());
    }

    #[test]
    fn mongodb_atlas_needs_access_token() {
        assert!(needs_access_token("mongodb-atlas"));
    }

    #[test]
    fn mongodb_atlas_does_not_match_other_mongodb_hosts() {
        assert!(providers_for_host("mongodb.com").is_empty());
        assert!(providers_for_host("atlas.mongodb.com").is_empty());
    }

    // ── Navan ─────────────────────────────────────────────────────────

    #[test]
    fn provider_for_host_navan() {
        assert_eq!(provider_for_host("api.navan.com"), Some(("navan", "Navan")));
        assert_eq!(providers_for_host("api.navan.com"), vec!["navan"]);
    }

    #[test]
    fn navan_api_uses_bearer() {
        let injections = build_app_injections("navan", "api.navan.com", "navan-token");
        assert_eq!(
            injections,
            vec![Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer navan-token".to_string().into(),
            }]
        );
    }

    #[test]
    fn navan_region_header_comes_from_credentials() {
        let headers = credential_headers("navan");
        assert_eq!(headers.len(), 1);
        assert_eq!(headers[0].credential_field, "ta_region");
        assert_eq!(headers[0].header_name, "X-ta-region");
    }

    #[test]
    fn navan_refreshes_via_client_credentials_not_oauth() {
        assert!(refresh_config("navan").is_none());
        assert!(needs_access_token("navan"));
    }

    #[test]
    fn navan_token_and_web_hosts_get_no_injection() {
        // The token hosts receive the client secret via Basic auth on refresh;
        // they must never also receive an injected bearer token.
        assert!(providers_for_host("app.navan.com").is_empty());
        assert!(providers_for_host("app-fra.navan.com").is_empty());
        assert!(providers_for_host("navan.com").is_empty());
        assert!(providers_for_host("evil-api.navan.com").is_empty());
    }

    // ── Docker Hub ────────────────────────────────────────────────────

    #[test]
    fn providers_for_docker_hub_host() {
        assert_eq!(providers_for_host("hub.docker.com"), vec!["docker"]);
    }

    #[test]
    fn provider_for_host_docker() {
        let result = provider_for_host("hub.docker.com");
        assert_eq!(result, Some(("docker", "Docker Hub")));
    }

    #[test]
    fn docker_api_uses_bearer() {
        let injections = build_app_injections("docker", "hub.docker.com", "eyJjwt_token_here");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer eyJjwt_token_here".to_string().into(),
            }
        );
    }

    #[test]
    fn docker_has_no_refresh_config() {
        assert!(refresh_config("docker").is_none());
    }

    #[test]
    fn docker_needs_access_token() {
        assert!(needs_access_token("docker"));
    }

    #[test]
    fn docker_does_not_match_other_docker_hosts() {
        assert!(providers_for_host("docker.com").is_empty());
        assert!(providers_for_host("registry.docker.com").is_empty());
        assert!(providers_for_host("index.docker.io").is_empty());
    }

    // ── Monday.com ────────────────────────────────────────────────────

    #[test]
    fn providers_for_monday_host() {
        assert_eq!(providers_for_host("api.monday.com"), vec!["monday"]);
    }

    #[test]
    fn provider_for_host_monday() {
        let result = provider_for_host("api.monday.com");
        assert_eq!(result, Some(("monday", "monday.com")));
    }

    #[test]
    fn monday_api_uses_bearer() {
        let injections = build_app_injections("monday", "api.monday.com", "test_token");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer test_token".to_string().into(),
            }
        );
    }

    #[test]
    fn monday_has_no_refresh_config() {
        assert!(refresh_config("monday").is_none());
    }

    #[test]
    fn monday_does_not_match_other_monday_hosts() {
        assert!(providers_for_host("monday.com").is_empty());
        assert!(providers_for_host("auth.monday.com").is_empty());
    }

    // ── Webflow ───────────────────────────────────────────────────────

    #[test]
    fn provider_for_host_webflow() {
        assert_eq!(providers_for_host("api.webflow.com"), vec!["webflow"]);
        assert_eq!(
            provider_for_host("api.webflow.com"),
            Some(("webflow", "Webflow"))
        );
    }

    #[test]
    fn webflow_api_uses_bearer() {
        let injections = build_app_injections("webflow", "api.webflow.com", "test_token");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer test_token".to_string().into(),
            }
        );
    }

    #[test]
    fn webflow_has_no_refresh_config() {
        assert!(refresh_config("webflow").is_none());
    }

    #[test]
    fn webflow_token_never_reaches_customer_sites() {
        assert!(providers_for_host("webflow.com").is_empty());
        assert!(providers_for_host("www.webflow.com").is_empty());
        assert!(providers_for_host("my-site.webflow.io").is_empty());
        assert!(providers_for_host("api.webflow.com.evil.com").is_empty());
    }

    // ── Edge cases ───────────────────────────────────────────────────

    #[test]
    fn unknown_provider_returns_empty() {
        let injections = build_app_injections("unknown", "api.github.com", "token");
        assert!(injections.is_empty());
    }

    #[test]
    fn unknown_host_for_provider_returns_empty() {
        let injections = build_app_injections("github", "unknown.com", "token");
        assert!(injections.is_empty());
    }

    #[test]
    fn path_pattern_unknown_provider_returns_wildcard() {
        assert_eq!(path_pattern_for("nonexistent", "any.host.com"), "*");
    }

    // ── provider_for_host ─────────────────────────────────────────────

    #[test]
    fn provider_for_host_returns_known_provider() {
        let result = provider_for_host("api.github.com");
        assert_eq!(result, Some(("github", "GitHub")));
    }

    #[test]
    fn provider_for_host_returns_none_for_unknown() {
        assert_eq!(provider_for_host("unknown.example.com"), None);
    }

    /// Slack is a channel (the agent's own Slack app), not a gateway app
    /// (plans/channel-aware-agents.md). The `AppProvider` was removed and
    /// the purge migration deleted the rows the old integration left, so
    /// the gateway must know nothing about slack.com: no provider for the
    /// host, and nothing to inject even when handed a token for it. A
    /// cached pre-purge connection row can therefore never reach Slack.
    /// MUTATION-PROOF: re-add a slack `AppProvider` and this fails.
    #[test]
    fn slack_is_not_a_gateway_provider() {
        assert_eq!(provider_for_host("slack.com"), None);
        assert_eq!(provider_for_host("api.slack.com"), None);
        assert_eq!(
            provider_for_host_and_path("slack.com", "/api/chat.postMessage"),
            None
        );
        assert!(build_app_injections("slack", "slack.com", "xoxb-legacy").is_empty());
        assert!(all_providers().all(|p| p.provider != "slack"));
    }

    #[test]
    fn provider_for_host_returns_first_match_for_shared_host() {
        // www.googleapis.com is shared by Gmail, Calendar, Drive, etc.
        // provider_for_host returns the first match in registry order.
        let result = provider_for_host("www.googleapis.com");
        assert!(result.is_some());
        let (provider, _) = result.unwrap();
        // Gmail comes before Calendar in the registry
        assert_eq!(provider, "gmail");
    }

    // ── provider_for_host_and_path ─────────────────────────────────────

    #[test]
    fn provider_for_host_and_path_disambiguates_shared_host() {
        let result = provider_for_host_and_path("www.googleapis.com", "/calendar/v3/calendars");
        assert_eq!(result, Some(("google-calendar", "Google Calendar")));

        let result = provider_for_host_and_path("www.googleapis.com", "/gmail/v1/users/me");
        assert_eq!(result, Some(("gmail", "Gmail")));

        let result = provider_for_host_and_path("www.googleapis.com", "/drive/v3/files");
        assert_eq!(result, Some(("google-drive", "Google Drive")));
    }

    #[test]
    fn provider_for_host_and_path_matches_batch_endpoints() {
        let result = provider_for_host_and_path("www.googleapis.com", "/batch/calendar/v3");
        assert_eq!(result, Some(("google-calendar", "Google Calendar")));

        let result = provider_for_host_and_path("www.googleapis.com", "/batch/gmail/v1");
        assert_eq!(result, Some(("gmail", "Gmail")));

        let result = provider_for_host_and_path("www.googleapis.com", "/batch/drive/v3");
        assert_eq!(result, Some(("google-drive", "Google Drive")));

        let result = provider_for_host_and_path("www.googleapis.com", "/batch/youtube/v3");
        assert_eq!(result, Some(("youtube", "YouTube")));
    }

    #[test]
    fn provider_for_host_and_path_falls_back_to_host_only() {
        // Dedicated subdomain — no path prefix needed
        let result = provider_for_host_and_path("gmail.googleapis.com", "/gmail/v1/users/me");
        assert_eq!(result, Some(("gmail", "Gmail")));

        let result = provider_for_host_and_path("api.github.com", "/user");
        assert_eq!(result, Some(("github", "GitHub")));
    }

    #[test]
    fn provider_for_host_and_path_returns_none_for_unknown() {
        assert_eq!(
            provider_for_host_and_path("unknown.example.com", "/foo"),
            None
        );
    }

    #[test]
    fn provider_for_host_and_path_returns_none_for_unrecognized_path_on_shared_host() {
        // www.googleapis.com is a shared host — unrecognized API paths must
        // return None instead of falling back to the first match (Gmail).
        assert_eq!(
            provider_for_host_and_path("www.googleapis.com", "/some-unknown-api/v1/resource"),
            None
        );
    }

    #[test]
    fn provider_identification_covers_every_path_its_credential_reaches() {
        // `/batch/drive` (no trailing slash) is a live Drive batch endpoint and
        // the `/batch/drive/*` injection pattern puts the Drive token on it, so
        // it must be identified as Drive — or Drive's folder guard never runs.
        let rules = build_app_injection_rules("google-drive", "www.googleapis.com", "t");
        for path in [
            "/batch/drive",
            "/batch/drive?x=1",
            "/drive",
            "/upload/drive",
        ] {
            assert!(
                rules
                    .iter()
                    .any(|(pattern, _)| inject::path_matches(path, pattern)),
                "{path} carries the credential"
            );
            assert_eq!(
                provider_for_host_and_path("www.googleapis.com", path),
                Some(("google-drive", "Google Drive")),
                "{path}"
            );
            assert!(provider_matches_host_and_path(
                "google-drive",
                "www.googleapis.com",
                path
            ));
        }
        // ...without bleeding onto a sibling that merely shares the prefix.
        assert_eq!(
            provider_for_host_and_path("www.googleapis.com", "/batch/drivex"),
            None
        );
    }

    // ── host_has_path_scoped_providers ─────────────────────────────────

    #[test]
    fn shared_host_is_path_scoped() {
        assert!(host_has_path_scoped_providers("www.googleapis.com"));
    }

    #[test]
    fn dedicated_subdomain_is_not_path_scoped() {
        assert!(!host_has_path_scoped_providers("gmail.googleapis.com"));
        assert!(!host_has_path_scoped_providers("api.github.com"));
    }

    #[test]
    fn unknown_host_is_not_path_scoped() {
        assert!(!host_has_path_scoped_providers("unknown.example.com"));
    }

    #[test]
    fn provider_for_host_includes_display_name() {
        let result = provider_for_host("gmail.googleapis.com");
        assert_eq!(result, Some(("gmail", "Gmail")));

        let result = provider_for_host("sheets.googleapis.com");
        assert_eq!(result, Some(("google-sheets", "Google Sheets")));
    }

    /// Shared hosts must not mix `None` and `Some` path prefixes — that would
    /// cause ambiguous injection (catch-all vs path-scoped rules on the same host).
    #[test]
    fn no_mixed_path_prefix_on_shared_hosts() {
        use std::collections::HashMap;
        let mut hosts: HashMap<&str, (bool, bool)> = HashMap::new();
        for provider in all_providers() {
            for rule in provider.host_rules {
                let host = match rule.pattern {
                    HostPattern::Exact(h) => h,
                    HostPattern::Suffix(_) => continue, // suffix rules don't share hosts
                    HostPattern::Declared => continue,  // no static host
                };
                let entry = hosts.entry(host).or_default();
                if rule.path_prefix.is_some() {
                    entry.0 = true; // has prefix
                } else {
                    entry.1 = true; // has catch-all
                }
            }
        }
        for (host, (has_prefix, has_catchall)) in &hosts {
            assert!(
                !(*has_prefix && *has_catchall),
                "host {host} mixes path-prefix and catch-all rules — this causes ambiguous injection"
            );
        }
    }

    // ── Vertex AI ────────────────────────────────────────────────────────

    #[test]
    fn providers_for_vertex_ai_hosts() {
        assert_eq!(
            providers_for_host("us-central1-aiplatform.googleapis.com"),
            vec!["vertex-ai"]
        );
        assert_eq!(
            providers_for_host("europe-west1-aiplatform.googleapis.com"),
            vec!["vertex-ai"]
        );
        assert_eq!(
            providers_for_host("asia-east1-aiplatform.googleapis.com"),
            vec!["vertex-ai"]
        );
    }

    #[test]
    fn vertex_ai_suffix_no_false_positives() {
        assert!(providers_for_host("aiplatform.googleapis.com").is_empty());
        assert!(providers_for_host("-aiplatform.googleapis.com").is_empty());
    }

    #[test]
    fn vertex_ai_uses_bearer() {
        let rules = build_app_injection_rules(
            "vertex-ai",
            "us-central1-aiplatform.googleapis.com",
            "ya29.test",
        );
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].0, "*");
        assert_eq!(
            rules[0].1,
            vec![Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer ya29.test".to_string().into(),
            }]
        );
    }

    #[test]
    fn provider_for_host_vertex_ai() {
        let result = provider_for_host("us-central1-aiplatform.googleapis.com");
        assert_eq!(result, Some(("vertex-ai", "Vertex AI")));
    }

    #[test]
    fn provider_for_host_and_path_vertex_ai() {
        let result = provider_for_host_and_path(
            "us-central1-aiplatform.googleapis.com",
            "/v1/projects/my-proj/locations/us-central1/publishers/anthropic/models/claude:streamRawPredict",
        );
        assert_eq!(result, Some(("vertex-ai", "Vertex AI")));
    }

    #[test]
    fn oauth2_token_endpoint_maps_to_vertex_ai() {
        assert_eq!(
            providers_for_host("oauth2.googleapis.com"),
            vec!["vertex-ai"]
        );
        assert!(is_intercept_target("oauth2.googleapis.com", "/token"));
        assert!(!is_intercept_target("oauth2.googleapis.com", "/authorize"));
    }

    // ── GitLab ────────────────────────────────────────────────────────

    #[test]
    fn provider_for_host_gitlab() {
        let result = provider_for_host("gitlab.com");
        assert_eq!(result, Some(("gitlab", "GitLab")));
    }

    #[test]
    fn gitlab_api_uses_bearer() {
        let injections = build_app_injections("gitlab", "gitlab.com", "glpat-test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer glpat-test123".to_string().into(),
            }
        );
    }

    #[test]
    fn gitlab_refresh_uses_form_body_format() {
        let config = refresh_config("gitlab").expect("gitlab should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
    }

    // ── Bitbucket ─────────────────────────────────────────────────────

    #[test]
    fn provider_for_host_bitbucket_api_and_git() {
        assert_eq!(
            provider_for_host("api.bitbucket.org"),
            Some(("bitbucket", "Bitbucket"))
        );
        assert_eq!(
            provider_for_host("bitbucket.org"),
            Some(("bitbucket", "Bitbucket"))
        );
        // A look-alike host never matches.
        assert_eq!(provider_for_host("evilbitbucket.org"), None);
        assert_eq!(provider_for_host("bitbucket.org.example.com"), None);
        assert!(build_app_injections("bitbucket", "evilbitbucket.org", "bb-tok").is_empty());
    }

    #[test]
    fn bitbucket_api_uses_bearer() {
        let injections = build_app_injections("bitbucket", "api.bitbucket.org", "bb-tok");
        assert_eq!(
            injections,
            vec![Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer bb-tok".to_string().into(),
            }]
        );
    }

    #[test]
    fn bitbucket_git_uses_x_token_auth_basic() {
        let injections = build_app_injections("bitbucket", "bitbucket.org", "bb-tok");
        let b64 = base64::engine::general_purpose::STANDARD;
        assert_eq!(
            injections,
            vec![Injection::SetHeader {
                name: "authorization".to_string(),
                value: format!("Basic {}", b64.encode("x-token-auth:bb-tok")).into(),
            }]
        );
    }

    #[test]
    fn bitbucket_refresh_is_form_with_basic_client_auth() {
        let config = refresh_config("bitbucket").expect("bitbucket refreshes");
        assert_eq!(
            config
                .endpoint_for_connection(&serde_json::json!({}))
                .as_deref(),
            Some("https://bitbucket.org/site/oauth2/access_token")
        );
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
        assert!(matches!(
            config.client_auth,
            ClientCredentialMethod::BasicAuth
        ));
        assert_eq!(config.client_id_env, "BITBUCKET_CLIENT_ID");
    }

    #[test]
    fn provider_for_host_trello() {
        assert_eq!(
            provider_for_host("api.trello.com"),
            Some(("trello", "Trello"))
        );
    }

    #[test]
    fn trello_uses_query_param_injection() {
        let rules = build_app_injection_rules("trello", "api.trello.com", "");
        assert_eq!(rules.len(), 1);
        let (pattern, injections) = &rules[0];
        assert_eq!(pattern, "*");
        // AuthStrategy::None produces no injections — params come from credential_params
        assert!(injections.is_empty());
    }

    #[test]
    fn trello_credential_params_defined() {
        let params = credential_params("trello");
        assert_eq!(params.len(), 2);
        assert_eq!(params[0].credential_field, "apiKey");
        assert_eq!(params[0].param_name, "key");
        assert_eq!(params[1].credential_field, "access_token");
        assert_eq!(params[1].param_name, "token");
    }

    #[test]
    fn trello_no_refresh() {
        assert!(refresh_config("trello").is_none());
    }

    // ── provider_matches_host_and_path ────────────────────────────────

    #[test]
    fn provider_matches_jira_unique_path() {
        assert!(provider_matches_host_and_path(
            "jira",
            "api.atlassian.com",
            "/ex/jira/rest/api/3/issue"
        ));
    }

    #[test]
    fn provider_matches_jira_shared_path() {
        assert!(provider_matches_host_and_path(
            "jira",
            "api.atlassian.com",
            "/oauth/token/accessible-resources"
        ));
    }

    #[test]
    fn provider_matches_confluence_shared_path() {
        assert!(provider_matches_host_and_path(
            "confluence",
            "api.atlassian.com",
            "/oauth/token/accessible-resources"
        ));
    }

    #[test]
    fn provider_does_not_match_wrong_path() {
        assert!(!provider_matches_host_and_path(
            "jira",
            "api.atlassian.com",
            "/ex/confluence/wiki/rest/api"
        ));
    }

    #[test]
    fn provider_does_not_match_wrong_host() {
        assert!(!provider_matches_host_and_path(
            "jira",
            "api.github.com",
            "/ex/jira/rest/api/3/issue"
        ));
    }

    // ── display_name_for_provider ─────────────────────────────────────

    #[test]
    fn display_name_for_known_providers() {
        assert_eq!(display_name_for_provider("jira"), Some("Jira"));
        assert_eq!(display_name_for_provider("confluence"), Some("Confluence"));
        assert_eq!(display_name_for_provider("gmail"), Some("Gmail"));
        assert_eq!(display_name_for_provider("github"), Some("GitHub"));
    }

    #[test]
    fn display_name_for_unknown_provider() {
        assert_eq!(display_name_for_provider("nonexistent"), None);
    }

    // ── JFrog Artifactory ─────────────────────────────────────────────

    #[test]
    fn providers_for_jfrog_host() {
        assert_eq!(
            providers_for_host("mycompany.jfrog.io"),
            vec!["jfrog-artifactory"]
        );
    }

    #[test]
    fn provider_for_host_jfrog() {
        let result = provider_for_host("mycompany.jfrog.io");
        assert_eq!(result, Some(("jfrog-artifactory", "JFrog Artifactory")));
    }

    #[test]
    fn jfrog_suffix_no_false_positives() {
        // The bare apex must NOT match (suffix requires something before it).
        assert!(providers_for_host("jfrog.io").is_empty());
        assert!(providers_for_host(".jfrog.io").is_empty());
    }

    #[test]
    fn jfrog_other_tenant_still_matches_provider_statically() {
        // Any *.jfrog.io matches the provider at the static level — the
        // per-connection host gate in connect.rs is what blocks injection to
        // tenants other than the connection's stored subdomain.
        assert_eq!(
            providers_for_host("evil.jfrog.io"),
            vec!["jfrog-artifactory"]
        );
    }

    #[test]
    fn jfrog_uses_bearer() {
        let injections = build_app_injections("jfrog-artifactory", "mycompany.jfrog.io", "t");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer t".to_string().into(),
            }
        );
    }

    #[test]
    fn jfrog_needs_access_token() {
        assert!(needs_access_token("jfrog-artifactory"));
    }

    #[test]
    fn jfrog_has_no_refresh_config() {
        assert!(refresh_config("jfrog-artifactory").is_none());
    }

    // ── Snowflake ─────────────────────────────────────────────────────

    #[test]
    fn providers_for_snowflake_host() {
        assert_eq!(
            providers_for_host("myorg-myaccount.snowflakecomputing.com"),
            vec!["snowflake"]
        );
    }

    #[test]
    fn provider_for_host_snowflake() {
        let result = provider_for_host("myorg-myaccount.snowflakecomputing.com");
        assert_eq!(result, Some(("snowflake", "Snowflake")));
    }

    #[test]
    fn snowflake_suffix_no_false_positives() {
        // The bare apex must NOT match (suffix requires something before it),
        // and neither may a lookalike domain that merely ends with the text.
        assert!(providers_for_host("snowflakecomputing.com").is_empty());
        assert!(providers_for_host(".snowflakecomputing.com").is_empty());
        assert!(providers_for_host("evilsnowflakecomputing.com").is_empty());
    }

    #[test]
    fn snowflake_other_tenant_still_matches_provider_statically() {
        // Any *.snowflakecomputing.com matches the provider at the static
        // level — the per-connection host gate in connect.rs is what blocks
        // injection to tenants other than the connection's stored host.
        assert_eq!(
            providers_for_host("evil-tenant.snowflakecomputing.com"),
            vec!["snowflake"]
        );
    }

    #[test]
    fn snowflake_uses_bearer() {
        let injections =
            build_app_injections("snowflake", "myorg-myaccount.snowflakecomputing.com", "pat");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer pat".to_string().into(),
            }
        );
    }

    #[test]
    fn snowflake_needs_access_token() {
        assert!(needs_access_token("snowflake"));
    }

    #[test]
    fn snowflake_has_no_refresh_config() {
        assert!(refresh_config("snowflake").is_none());
    }

    #[test]
    fn snowflake_has_credential_host_field() {
        assert_eq!(
            credential_host_field("snowflake", "myorg-myaccount.snowflakecomputing.com"),
            Some("host")
        );
    }

    // ── PostgreSQL ────────────────────────────────────────────────────

    /// The policy zone names a connection's statements for the engine and the
    /// activity feed, and never carries a credential: Postgres logs in on its
    /// own wire, never through an HTTP header.
    #[test]
    fn postgres_zone_identifies_the_provider_and_never_injects() {
        let host = format!("c1{POSTGRES_POLICY_ZONE}");
        assert_eq!(
            provider_for_host_and_path(&host, "/sql/read"),
            Some((POSTGRES_PROVIDER, "PostgreSQL"))
        );
        assert!(!needs_access_token(POSTGRES_PROVIDER));
        assert!(build_app_injections(POSTGRES_PROVIDER, &host, "secret").is_empty());
        assert!(
            build_app_injection_rules(POSTGRES_PROVIDER, &host, "secret")
                .iter()
                .all(|(_, injections)| injections.is_empty())
        );
    }

    /// No real host is ever in the zone: the bare zone, a lookalike, and a
    /// public name that merely contains `postgres` all match nothing.
    #[test]
    fn postgres_zone_matches_no_real_host() {
        for host in [
            "postgres.onecli.invalid",
            "c1.postgres.onecli.invalid.evil.com",
            "db.postgres.example.com",
            "postgres.example.com",
        ] {
            assert_eq!(provider_for_host_and_path(host, "/"), None, "{host}");
        }
    }

    // ── Salesforce ────────────────────────────────────────────────────

    #[test]
    fn provider_for_salesforce_my_domain_hosts() {
        // Production, sandbox, and the partitioned non-production domains
        // (Developer Edition, scratch, patch) all live under the same zone.
        for host in [
            "acme.my.salesforce.com",
            "acme--dev.sandbox.my.salesforce.com",
            "acme-dev-ed.develop.my.salesforce.com",
            "acme.scratch.my.salesforce.com",
        ] {
            assert_eq!(
                provider_for_host_and_path(host, "/services/data/v66.0/query"),
                Some(("salesforce", "Salesforce")),
                "{host}"
            );
        }
    }

    #[test]
    fn salesforce_suffix_no_false_positives() {
        assert!(providers_for_host("my.salesforce.com").is_empty());
        // Salesforce's own login hosts are NOT org API hosts: a token must
        // never be injected into an authorization endpoint.
        assert!(providers_for_host("login.salesforce.com").is_empty());
        assert!(providers_for_host("test.salesforce.com").is_empty());
        assert!(providers_for_host("acme.my.salesforce.com.evil.test").is_empty());
    }

    #[test]
    fn alias_hosts_map_to_their_provider_but_never_inject() {
        for (host, expected) in [
            ("login.salesforce.com", ("salesforce", "Salesforce")),
            ("test.salesforce.com", ("salesforce", "Salesforce")),
            ("api.salesforce.com", ("salesforce", "Salesforce")),
            ("LOGIN.Salesforce.com:443", ("salesforce", "Salesforce")),
            ("api.snowflake.com", ("snowflake", "Snowflake")),
            ("app.snowflake.com", ("snowflake", "Snowflake")),
        ] {
            assert_eq!(
                alias_host(host).map(|a| a.provider),
                Some(expected.0),
                "{host}"
            );
            // Guidance only: an alias must never become an injection host.
            assert!(providers_for_host(host).is_empty(), "{host}");
            assert_eq!(guidance_provider_for(host, "/x"), Some(expected), "{host}");
        }
        // Neither an alias nor (off the REST prefix) an injecting host: no
        // provider is named, so the failure falls through to the generic
        // guidance rather than being pinned on Salesforce.
        for host in [
            "acme.my.salesforce.com",
            "evil.test",
            "login.salesforce.com.evil.test",
        ] {
            assert!(alias_host(host).is_none(), "{host}");
            assert_eq!(guidance_provider_for(host, "/x"), None, "{host}");
        }
    }

    /// A shared host is explained per path, so a Calendar account never
    /// answers for a Gmail request; a host two apps fully share (GitHub and
    /// the GitHub App) is explained by either; an alias by its owner alone.
    #[test]
    fn provider_explains_follows_the_path_on_a_shared_host() {
        let gmail = ("www.googleapis.com", "/gmail/v1/users/me/messages");
        assert!(provider_explains("gmail", gmail.0, gmail.1));
        assert!(!provider_explains("google-calendar", gmail.0, gmail.1));
        assert!(!provider_explains("gmail", gmail.0, "/calendar/v3/x"));

        for provider in ["github", "github-app"] {
            assert!(provider_explains(provider, "api.github.com", "/user"));
        }

        let alias = ("login.salesforce.com", "/services/oauth2/userinfo");
        assert!(provider_explains("salesforce", alias.0, alias.1));
        assert!(!provider_explains("snowflake", alias.0, alias.1));
        assert!(!provider_explains("resend", "api.github.com", "/user"));
    }

    /// Every alias names a real host-bound provider: an alias exists only to
    /// point an agent at a bound host, so one without a gate is a typo.
    #[test]
    fn every_alias_belongs_to_a_host_bound_provider() {
        for alias in ALIAS_HOSTS {
            assert!(is_host_bound(alias.provider), "{}", alias.host);
            assert!(
                alias.wrong_host_404_prefix.starts_with('/'),
                "{}",
                alias.host
            );
        }
        for provider in TENANT_ONLY_ZONES {
            assert!(is_host_bound(provider), "{provider}");
        }
        assert!(!zone_404_means_wrong_host("jfrog-artifactory"));
        assert!(is_host_bound("jfrog-artifactory"));
        assert!(!is_host_bound("github"));
    }

    #[test]
    fn salesforce_injects_only_on_the_rest_api_path() {
        // The credential is scoped to the REST API, so Visualforce, Experience
        // Cloud and other same-host surfaces never receive it.
        assert!(provider_matches_host_and_path(
            "salesforce",
            "acme.my.salesforce.com",
            "/services/data/v66.0/sobjects/Account"
        ));
        for path in ["/services/apexrest/custom", "/apex/MyPage", "/"] {
            assert!(
                !provider_matches_host_and_path("salesforce", "acme.my.salesforce.com", path),
                "{path}"
            );
        }
    }

    #[test]
    fn salesforce_uses_bearer() {
        let injections = build_app_injections("salesforce", "acme.my.salesforce.com", "t");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer t".to_string().into(),
            }
        );
    }

    #[test]
    fn salesforce_has_credential_host_field() {
        // Any *.my.salesforce.com matches the provider statically; this field
        // is what pins a connection's token to its own org host.
        assert_eq!(
            credential_host_field("salesforce", "acme.my.salesforce.com"),
            Some("instance_host")
        );
    }

    #[test]
    fn salesforce_refreshes_against_the_connection_s_own_login_host() {
        let config = refresh_config("salesforce").expect("salesforce refreshes");
        // Default (production) when nothing is stored or the value is unknown.
        assert_eq!(
            config
                .endpoint_for_connection(&serde_json::json!({}))
                .as_deref(),
            Some("https://login.salesforce.com/services/oauth2/token")
        );
        assert_eq!(
            config.endpoint_for_connection(&serde_json::json!({"token_endpoint": "https://test.salesforce.com/services/oauth2/token"})).as_deref(),
Some("https://test.salesforce.com/services/oauth2/token")
        );
        // A stored endpoint outside the allowlist must never be dialed: the
        // client secret would otherwise be posted to an attacker's host.
        for stored in [
            "https://evil.test/services/oauth2/token",
            "https://login.salesforce.com.evil.test/services/oauth2/token",
            "http://test.salesforce.com/services/oauth2/token",
            "",
        ] {
            assert_eq!(
                config
                    .endpoint_for_connection(&serde_json::json!({"token_endpoint": stored}))
                    .as_deref(),
                Some("https://login.salesforce.com/services/oauth2/token"),
                "{stored}"
            );
        }
    }

    #[test]
    fn providers_without_alternates_ignore_a_stored_endpoint() {
        let config = refresh_config("google-calendar").expect("google refreshes");
        assert_eq!(
            config
                .endpoint_for_connection(
                    &serde_json::json!({"token_endpoint": "https://evil.test/token"})
                )
                .as_deref(),
            Some("https://oauth2.googleapis.com/token")
        );
    }

    /// The incident: Salesforce's token endpoint reported more than its
    /// org's session timeout allowed. A refreshed token is trusted for 10
    /// minutes at most, like a freshly connected one.
    #[test]
    fn a_refreshed_salesforce_token_is_trusted_for_ten_minutes_at_most() {
        let config = refresh_config("salesforce").expect("salesforce refreshes");
        assert_eq!(config.trusted_lifetime(3600), 600);
        // A shorter report is kept as it is.
        assert_eq!(config.trusted_lifetime(300), 300);
        // Every other provider keeps what it reports.
        let gitlab = refresh_config("gitlab").expect("gitlab refreshes");
        assert_eq!(gitlab.trusted_lifetime(7200), 7200);
    }

    /// The gateway's refused-token resend (`proxy::stale_token`) re-sends a
    /// request with ONLY a new `Authorization: Bearer` value. A provider that
    /// opts in must therefore carry its whole credential in that one header:
    /// Bearer on every host rule, and no credential headers, params, host
    /// rewrite, finalizer or body transform that would still hold the refused
    /// token or be bound to the first send.
    #[test]
    fn a_provider_recovering_from_refusals_injects_only_a_bearer_header() {
        let mut opted_in = 0;
        for app in all_providers() {
            let Some(config) = app.refresh else { continue };
            if config.stale_token_error_codes.is_empty() {
                continue;
            }
            opted_in += 1;
            let p = app.provider;
            assert!(
                app.host_rules
                    .iter()
                    .all(|r| matches!(r.strategy, AuthStrategy::Bearer)),
                "{p}: every host rule must be Bearer"
            );
            assert!(app.credential_headers.is_empty(), "{p}: credential headers");
            assert!(app.credential_params.is_empty(), "{p}: credential params");
            assert!(app.host_rewrite.is_none(), "{p}: host rewrite");
            assert!(app.finalizer.is_none(), "{p}: finalizer");
            assert!(app.body_transform.is_none(), "{p}: body transform");
        }
        assert_eq!(opted_in, 1, "only Salesforce opts in today");
    }

    #[test]
    fn only_salesforce_dead_token_codes_are_stale() {
        let sf = refresh_config("salesforce").expect("salesforce refreshes");
        // Salesforce's REST error shape: an array of {message, errorCode}.
        assert!(sf.is_stale_token_error(
            br#"[{"message":"INVALID_JWT_FORMAT","errorCode":"INVALID_AUTH_HEADER"}]"#
        ));
        assert!(sf.is_stale_token_error(
            br#"[{"message":"Session expired or invalid","errorCode":"INVALID_SESSION_ID"}]"#
        ));
        assert!(sf.is_stale_token_error(br#"{"errorCode":"INVALID_SESSION_ID"}"#));
        // Any other refusal is not one.
        assert!(!sf.is_stale_token_error(
            br#"[{"message":"insufficient access","errorCode":"INSUFFICIENT_ACCESS"}]"#
        ));
        assert!(!sf.is_stale_token_error(b"<html>401</html>"));
        assert!(!sf.is_stale_token_error(br#""INVALID_SESSION_ID""#));
        // Every other provider opts out.
        let gitlab = refresh_config("gitlab").expect("gitlab refreshes");
        assert!(!gitlab.is_stale_token_error(br#"[{"errorCode":"INVALID_SESSION_ID"}]"#));
    }

    // ── credential_host_field ─────────────────────────────────────────

    #[test]
    fn jfrog_has_credential_host_field() {
        assert_eq!(
            credential_host_field("jfrog-artifactory", "mycompany.jfrog.io"),
            Some("subdomain")
        );
    }

    #[test]
    fn normal_providers_have_no_credential_host_field() {
        assert_eq!(credential_host_field("github", "api.github.com"), None);
        assert_eq!(credential_host_field("resend", "api.resend.com"), None);
        assert_eq!(credential_host_field("nonexistent", "anything.com"), None);
    }

    // ── normalize_host ────────────────────────────────────────────────

    #[test]
    fn normalize_host_passthrough() {
        assert_eq!(normalize_host("mycompany.jfrog.io"), "mycompany.jfrog.io");
    }

    #[test]
    fn normalize_host_strips_scheme_path_port_and_lowercases() {
        assert_eq!(
            normalize_host("https://MyCompany.JFrog.io/artifactory/api"),
            "mycompany.jfrog.io"
        );
        assert_eq!(
            normalize_host("mycompany.jfrog.io:443"),
            "mycompany.jfrog.io"
        );
        assert_eq!(
            normalize_host("  HTTP://MYCOMPANY.JFROG.IO  "),
            "mycompany.jfrog.io"
        );
        assert_eq!(normalize_host("mycompany.jfrog.io/"), "mycompany.jfrog.io");
    }

    #[test]
    fn normalize_host_empty() {
        assert_eq!(normalize_host(""), "");
    }

    // ── Zoom ──────────────────────────────────────────────────────

    #[test]
    fn providers_for_zoom_host() {
        assert_eq!(providers_for_host("api.zoom.us"), vec!["zoom"]);
    }

    #[test]
    fn provider_for_host_zoom() {
        let result = provider_for_host("api.zoom.us");
        assert_eq!(result, Some(("zoom", "Zoom")));
    }

    #[test]
    fn zoom_api_uses_bearer() {
        let injections = build_app_injections("zoom", "api.zoom.us", "zoom-test-access-token");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer zoom-test-access-token".to_string().into(),
            }
        );
    }

    #[test]
    fn zoom_refresh_uses_form_and_basic_auth() {
        let config = refresh_config("zoom").expect("zoom should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
        assert!(matches!(
            config.client_auth,
            ClientCredentialMethod::BasicAuth
        ));
    }

    #[test]
    fn zoom_needs_access_token() {
        assert!(needs_access_token("zoom"));
    }

    #[test]
    fn zoom_no_false_positives() {
        assert!(providers_for_host("zoom.us").is_empty());
        assert!(providers_for_host("www.zoom.us").is_empty());
    }

    // ── LinkedIn ──────────────────────────────────────────────────

    #[test]
    fn providers_for_linkedin_host() {
        assert_eq!(providers_for_host("api.linkedin.com"), vec!["linkedin"]);
    }

    #[test]
    fn provider_for_host_linkedin() {
        let result = provider_for_host("api.linkedin.com");
        assert_eq!(result, Some(("linkedin", "LinkedIn")));
    }

    #[test]
    fn linkedin_api_uses_bearer() {
        let injections =
            build_app_injections("linkedin", "api.linkedin.com", "linkedin-test-access-token");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer linkedin-test-access-token".to_string().into(),
            }
        );
    }

    #[test]
    fn linkedin_has_refresh_config() {
        let cfg = refresh_config("linkedin").expect("linkedin should have refresh config");
        assert_eq!(
            cfg.endpoint_for_connection(&serde_json::json!({}))
                .as_deref(),
            Some("https://www.linkedin.com/oauth/v2/accessToken")
        );
    }

    #[test]
    fn linkedin_needs_access_token() {
        assert!(needs_access_token("linkedin"));
    }

    #[test]
    fn linkedin_no_false_positives() {
        assert!(providers_for_host("linkedin.com").is_empty());
        assert!(providers_for_host("www.linkedin.com").is_empty());
    }

    // ── Supabase ──────────────────────────────────────────────────

    #[test]
    fn providers_for_supabase_host() {
        assert_eq!(providers_for_host("api.supabase.com"), vec!["supabase"]);
    }

    #[test]
    fn provider_for_host_supabase() {
        let result = provider_for_host("api.supabase.com");
        assert_eq!(result, Some(("supabase", "Supabase")));
    }

    #[test]
    fn supabase_api_uses_bearer() {
        let injections = build_app_injections("supabase", "api.supabase.com", "sbp_test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer sbp_test123".to_string().into(),
            }
        );
    }

    #[test]
    fn supabase_refresh_uses_form_and_basic_auth() {
        let config = refresh_config("supabase").expect("supabase should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
        assert!(matches!(
            config.client_auth,
            ClientCredentialMethod::BasicAuth
        ));
    }

    #[test]
    fn supabase_no_false_positives() {
        assert!(providers_for_host("supabase.com").is_empty());
        assert!(providers_for_host("www.supabase.com").is_empty());
    }

    // ── Affinity ──────────────────────────────────────────────────

    #[test]
    fn providers_for_affinity_api_host() {
        assert_eq!(providers_for_host("api.affinity.co"), vec!["affinity"]);
    }

    #[test]
    fn providers_for_affinity_mcp_host() {
        assert_eq!(providers_for_host("mcp.affinity.co"), vec!["affinity"]);
    }

    #[test]
    fn provider_for_host_affinity_api() {
        let result = provider_for_host("api.affinity.co");
        assert_eq!(result, Some(("affinity", "Affinity")));
    }

    #[test]
    fn provider_for_host_affinity_mcp() {
        let result = provider_for_host("mcp.affinity.co");
        assert_eq!(result, Some(("affinity", "Affinity")));
    }

    #[test]
    fn affinity_api_uses_bearer() {
        let injections = build_app_injections("affinity", "api.affinity.co", "test_api_key");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer test_api_key".to_string().into(),
            }
        );
    }

    #[test]
    fn affinity_mcp_uses_bearer() {
        let injections = build_app_injections("affinity", "mcp.affinity.co", "test_api_key");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer test_api_key".to_string().into(),
            }
        );
    }

    #[test]
    fn affinity_has_no_refresh_config() {
        assert!(refresh_config("affinity").is_none());
    }

    #[test]
    fn affinity_needs_access_token() {
        assert!(needs_access_token("affinity"));
    }

    #[test]
    fn affinity_no_false_positives() {
        assert!(providers_for_host("affinity.co").is_empty());
        assert!(providers_for_host("www.affinity.co").is_empty());
    }

    // ── Datadog ──────────────────────────────────────────────────

    #[test]
    fn providers_for_datadog_hosts() {
        assert_eq!(providers_for_host("api.datadoghq.com"), vec!["datadog"]);
        assert_eq!(providers_for_host("api.us3.datadoghq.com"), vec!["datadog"]);
        assert_eq!(providers_for_host("api.us5.datadoghq.com"), vec!["datadog"]);
        assert_eq!(providers_for_host("api.ap1.datadoghq.com"), vec!["datadog"]);
        assert_eq!(providers_for_host("api.ap2.datadoghq.com"), vec!["datadog"]);
        assert_eq!(providers_for_host("api.datadoghq.eu"), vec!["datadog"]);
        assert_eq!(providers_for_host("api.ddog-gov.com"), vec!["datadog"]);
        assert_eq!(providers_for_host("api.us2.ddog-gov.com"), vec!["datadog"]);
    }

    #[test]
    fn providers_for_datadog_mcp_hosts() {
        assert_eq!(providers_for_host("mcp.datadoghq.com"), vec!["datadog"]);
        assert_eq!(providers_for_host("mcp.datadoghq.eu"), vec!["datadog"]);
        assert_eq!(providers_for_host("mcp.ddog-gov.com"), vec!["datadog"]);
    }

    #[test]
    fn datadog_no_false_positives() {
        assert!(providers_for_host("datadoghq.com").is_empty());
        assert!(providers_for_host("datadoghq.eu").is_empty());
        assert!(providers_for_host("ddog-gov.com").is_empty());
    }

    #[test]
    fn provider_for_host_datadog() {
        let result = provider_for_host("api.datadoghq.com");
        assert_eq!(result, Some(("datadog", "Datadog")));
    }

    #[test]
    fn datadog_rewrite_host_api() {
        let creds = serde_json::json!({"site": "us5", "apiKey": "k", "appKey": "a"});
        assert_eq!(
            rewrite_host("datadog", &creds, "api.datadoghq.com"),
            Some("api.us5.datadoghq.com".to_string()),
        );
    }

    #[test]
    fn datadog_rewrite_host_mcp() {
        let creds = serde_json::json!({"site": "us5", "apiKey": "k", "appKey": "a"});
        assert_eq!(
            rewrite_host("datadog", &creds, "mcp.datadoghq.com"),
            Some("mcp.us5.datadoghq.com".to_string()),
        );
    }

    #[test]
    fn datadog_rewrite_host_mcp_us1_unchanged() {
        let creds = serde_json::json!({"site": "us1", "apiKey": "k", "appKey": "a"});
        assert_eq!(
            rewrite_host("datadog", &creds, "mcp.datadoghq.com"),
            Some("mcp.datadoghq.com".to_string()),
        );
    }

    #[test]
    fn datadog_rewrite_host_eu() {
        let creds = serde_json::json!({"site": "eu", "apiKey": "k", "appKey": "a"});
        assert_eq!(
            rewrite_host("datadog", &creds, "api.datadoghq.com"),
            Some("api.datadoghq.eu".to_string()),
        );
        assert_eq!(
            rewrite_host("datadog", &creds, "mcp.datadoghq.com"),
            Some("mcp.datadoghq.eu".to_string()),
        );
    }

    #[test]
    fn datadog_rewrite_host_compound_subdomain() {
        let creds = serde_json::json!({"site": "us5", "apiKey": "k", "appKey": "a"});
        assert_eq!(
            rewrite_host("datadog", &creds, "http-intake.logs.us5.datadoghq.com"),
            Some("http-intake.logs.us5.datadoghq.com".to_string()),
        );
    }

    #[test]
    fn datadog_rewrite_host_compound_subdomain_generic() {
        let creds = serde_json::json!({"site": "us5", "apiKey": "k", "appKey": "a"});
        assert_eq!(
            rewrite_host("datadog", &creds, "http-intake.logs.datadoghq.com"),
            Some("http-intake.logs.us5.datadoghq.com".to_string()),
        );
    }

    #[test]
    fn datadog_no_auth_header_injected() {
        let injections = build_app_injections("datadog", "api.datadoghq.com", "unused");
        assert!(
            injections.is_empty(),
            "Datadog should not inject Authorization header"
        );
    }

    #[test]
    fn datadog_credential_headers_defined() {
        let headers = credential_headers("datadog");
        assert_eq!(headers.len(), 2);
        assert_eq!(headers[0].credential_field, "apiKey");
        assert_eq!(headers[0].header_name, "DD-API-KEY");
        assert_eq!(headers[1].credential_field, "appKey");
        assert_eq!(headers[1].header_name, "DD-APPLICATION-KEY");
    }

    // ── AWS Role ──────────────────────────────────────────────────

    #[test]
    fn finalizer_for_provider_aws_role() {
        assert_eq!(
            finalizer_for_provider("aws-role"),
            Some(RequestFinalizer::AwsAssumeRole)
        );
    }

    #[test]
    fn aws_role_not_shadowed_by_aws_in_host_lookup() {
        let host_finalizer = finalizer_for_host("s3.us-east-1.amazonaws.com");
        let role_finalizer = finalizer_for_provider("aws-role");
        assert_eq!(
            host_finalizer,
            Some(RequestFinalizer::AwsSigV4),
            "host lookup returns AwsSigV4 (first match)"
        );
        assert_eq!(
            role_finalizer,
            Some(RequestFinalizer::AwsAssumeRole),
            "provider lookup returns AwsAssumeRole (connection-aware)"
        );
    }

    // ── Microsoft OneNote ─────────────────────────────────────────

    #[test]
    fn providers_for_microsoft_onenote_host() {
        let providers = providers_for_host("graph.microsoft.com");
        assert!(
            providers.contains(&"microsoft-onenote"),
            "expected microsoft-onenote provider for graph.microsoft.com"
        );
    }

    #[test]
    fn microsoft_onenote_path_disambiguation() {
        use crate::provider_for_host_and_path;
        let result =
            provider_for_host_and_path("graph.microsoft.com", "/v1.0/me/onenote/notebooks");
        assert_eq!(result, Some(("microsoft-onenote", "Microsoft OneNote")));
    }

    #[test]
    fn microsoft_onenote_beta_path() {
        use crate::provider_for_host_and_path;
        let result = provider_for_host_and_path(
            "graph.microsoft.com",
            "/beta/me/onenote/pages/abc123/content",
        );
        assert_eq!(result, Some(("microsoft-onenote", "Microsoft OneNote")));
    }

    #[test]
    fn microsoft_onenote_uses_bearer() {
        let injections = build_app_injections(
            "microsoft-onenote",
            "graph.microsoft.com",
            "eyJ0eXAi.onenote_test",
        );
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer eyJ0eXAi.onenote_test".to_string().into(),
            }
        );
    }

    #[test]
    fn microsoft_onenote_has_refresh_config() {
        let cfg = refresh_config("microsoft-onenote")
            .expect("microsoft-onenote should have refresh config");
        assert_eq!(
            cfg.endpoint_for_connection(&serde_json::json!({}))
                .as_deref(),
            Some("https://login.microsoftonline.com/common/oauth2/v2.0/token")
        );
    }

    #[test]
    fn microsoft_onenote_no_conflict_with_outlook_mail() {
        use crate::provider_for_host_and_path;
        let result = provider_for_host_and_path("graph.microsoft.com", "/v1.0/me/messages/abc123");
        assert_eq!(result, Some(("outlook-mail", "Outlook Mail")));
    }

    #[test]
    fn microsoft_onenote_no_conflict_with_outlook_calendar() {
        use crate::provider_for_host_and_path;
        let result = provider_for_host_and_path("graph.microsoft.com", "/v1.0/me/events/abc123");
        assert_eq!(result, Some(("outlook-calendar", "Outlook Calendar")));
    }

    // ── Dropbox ──────────────────────────────────────────────────

    #[test]
    fn providers_for_dropbox_api_host() {
        assert_eq!(providers_for_host("api.dropboxapi.com"), vec!["dropbox"]);
    }

    #[test]
    fn providers_for_dropbox_content_host() {
        assert_eq!(
            providers_for_host("content.dropboxapi.com"),
            vec!["dropbox"]
        );
    }

    #[test]
    fn provider_for_host_dropbox() {
        let result = provider_for_host("api.dropboxapi.com");
        assert_eq!(result, Some(("dropbox", "Dropbox")));
    }

    #[test]
    fn dropbox_api_uses_bearer() {
        let injections = build_app_injections("dropbox", "api.dropboxapi.com", "sl.test_token_abc");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer sl.test_token_abc".to_string().into(),
            }
        );
    }

    #[test]
    fn dropbox_content_uses_bearer() {
        let injections =
            build_app_injections("dropbox", "content.dropboxapi.com", "sl.test_token_abc");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer sl.test_token_abc".to_string().into(),
            }
        );
    }

    #[test]
    fn dropbox_refresh_uses_form_body_format() {
        let config = refresh_config("dropbox").expect("dropbox should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
        assert!(matches!(config.client_auth, ClientCredentialMethod::Body));
    }

    // ── Fly.io ──────────────────────────────────────────────────

    #[test]
    fn providers_for_flyio_machines_host() {
        assert_eq!(providers_for_host("api.machines.dev"), vec!["flyio"]);
    }

    #[test]
    fn providers_for_flyio_graphql_host() {
        assert_eq!(providers_for_host("api.fly.io"), vec!["flyio"]);
    }

    #[test]
    fn flyio_machines_api_uses_bearer() {
        let injections = build_app_injections("flyio", "api.machines.dev", "FlyV1 fm2_test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer FlyV1 fm2_test123".to_string().into(),
            }
        );
    }

    #[test]
    fn flyio_graphql_api_uses_bearer() {
        let injections = build_app_injections("flyio", "api.fly.io", "FlyV1 fm2_test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer FlyV1 fm2_test123".to_string().into(),
            }
        );
    }

    #[test]
    fn provider_for_host_flyio() {
        let result = provider_for_host("api.machines.dev");
        assert_eq!(result, Some(("flyio", "Fly.io")));
    }

    // ── Sentry ───────────────────────────────────────────────────

    #[test]
    fn providers_for_sentry_host() {
        assert_eq!(providers_for_host("sentry.io"), vec!["sentry"]);
    }

    #[test]
    fn providers_for_sentry_regional_hosts() {
        assert_eq!(providers_for_host("us.sentry.io"), vec!["sentry"]);
        assert_eq!(providers_for_host("de.sentry.io"), vec!["sentry"]);
    }

    #[test]
    fn sentry_suffix_no_false_positives() {
        assert!(providers_for_host(".sentry.io").is_empty());
    }

    #[test]
    fn provider_for_host_sentry() {
        let result = provider_for_host("sentry.io");
        assert_eq!(result, Some(("sentry", "Sentry")));
    }

    #[test]
    fn provider_for_host_sentry_regional() {
        let result = provider_for_host("us.sentry.io");
        assert_eq!(result, Some(("sentry", "Sentry")));
    }

    #[test]
    fn sentry_api_uses_bearer() {
        let injections = build_app_injections("sentry", "sentry.io", "test_token_abc");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer test_token_abc".to_string().into(),
            }
        );
    }

    #[test]
    fn sentry_regional_api_uses_bearer() {
        let injections = build_app_injections("sentry", "us.sentry.io", "test_token_abc");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer test_token_abc".to_string().into(),
            }
        );
    }

    #[test]
    fn sentry_refresh_uses_form_body_format() {
        let config = refresh_config("sentry").expect("sentry should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
    }

    // ── Granola ──────────────────────────────────────────────────────

    #[test]
    fn providers_for_granola_host() {
        assert_eq!(providers_for_host("public-api.granola.ai"), vec!["granola"]);
    }

    #[test]
    fn granola_api_uses_bearer() {
        let injections = build_app_injections("granola", "public-api.granola.ai", "grn_test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer grn_test123".to_string().into(),
            }
        );
    }

    #[test]
    fn granola_has_no_refresh_config() {
        assert!(refresh_config("granola").is_none());
    }

    #[test]
    fn granola_no_false_positives() {
        assert!(providers_for_host("granola.ai").is_empty());
        assert!(providers_for_host("www.granola.ai").is_empty());
    }

    // ── Fireflies ──────────────────────────────────────────────────────

    #[test]
    fn providers_for_fireflies_host() {
        assert_eq!(providers_for_host("api.fireflies.ai"), vec!["fireflies"]);
    }

    // ── Timeless ───────────────────────────────────────────────────────

    #[test]
    fn providers_for_timeless_host() {
        assert_eq!(providers_for_host("api.timeless.day"), vec!["timeless"]);
        assert_eq!(
            provider_for_host("api.timeless.day"),
            Some(("timeless", "Timeless"))
        );
        // Only the API host: the dashboard and lookalikes get nothing.
        for host in [
            "my.timeless.day",
            "timeless.day",
            "api.timeless.day.evil.example",
            "evilapi.timeless.day",
        ] {
            assert!(providers_for_host(host).is_empty(), "{host}");
        }
    }

    #[test]
    fn timeless_api_uses_bearer() {
        let injections = build_app_injections("timeless", "api.timeless.day", "abc123");
        assert_eq!(
            injections,
            vec![Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer abc123".to_string().into(),
            }]
        );
        assert!(needs_access_token("timeless"));
        assert!(refresh_config("timeless").is_none());
        assert!(credential_headers("timeless").is_empty());
    }

    #[test]
    fn timeless_injects_on_both_rest_and_mcp() {
        // A single host rule (path_prefix: None) covers both API surfaces, so
        // the catalog must describe both (its `mcp_access` tool).
        assert!(provider_matches_host_and_path(
            "timeless",
            "api.timeless.day",
            "/v1/meetings"
        ));
        assert!(provider_matches_host_and_path(
            "timeless",
            "api.timeless.day",
            "/mcp/"
        ));
    }

    // ── Circleback ─────────────────────────────────────────────────────
    #[test]
    fn providers_for_circleback_host() {
        assert_eq!(providers_for_host("circleback.ai"), vec!["circleback"]);
        // Only the apex host: subdomains and lookalikes get nothing.
        for host in [
            "www.circleback.ai",
            "support.circleback.ai",
            "circleback.ai.evil.example",
            "evilcircleback.ai",
        ] {
            assert!(providers_for_host(host).is_empty(), "{host}");
        }
    }

    #[test]
    fn circleback_api_uses_bearer() {
        let injections = build_app_injections("circleback", "circleback.ai", "cb_abc123");
        assert_eq!(
            injections,
            vec![Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer cb_abc123".to_string().into(),
            }]
        );
        assert!(needs_access_token("circleback"));
        assert!(refresh_config("circleback").is_none());
        assert!(credential_headers("circleback").is_empty());
    }

    #[test]
    fn circleback_injects_under_api_only() {
        // The API shares the host with the web app: the key must reach /api/
        // and never the app's own pages or a lookalike prefix.
        for path in [
            "/api/meetings",
            "/api/meeting/m1/transcript",
            "/api/oauth/test",
        ] {
            assert!(
                provider_matches_host_and_path("circleback", "circleback.ai", path),
                "{path}"
            );
        }
        for path in [
            "/",
            "/settings",
            "/docs/api",
            "/apix/meetings",
            "/apimeetings",
        ] {
            assert!(
                !provider_matches_host_and_path("circleback", "circleback.ai", path),
                "{path}"
            );
        }
        assert_eq!(
            provider_for_host_and_path("circleback.ai", "/api/meetings"),
            Some(("circleback", "Circleback"))
        );
        // The rule the proxy actually installs (build_app_injection_rules) is
        // the path_prefix turned into a pattern: one Bearer rule on /api/*.
        let rules = build_app_injection_rules("circleback", "circleback.ai", "cb_abc123");
        assert_eq!(
            rules,
            vec![(
                "/api/*".to_string(),
                vec![Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: "Bearer cb_abc123".to_string().into(),
                }]
            )]
        );
    }

    // ── Pylon ──────────────────────────────────────────────────────────
    #[test]
    fn providers_for_pylon_hosts() {
        // Both regional API hosts, and only those.
        assert_eq!(providers_for_host("api.usepylon.com"), vec!["pylon"]);
        assert_eq!(providers_for_host("api.eu.usepylon.com"), vec!["pylon"]);
        assert_eq!(
            provider_for_host("api.eu.usepylon.com"),
            Some(("pylon", "Pylon"))
        );
        // The apex, the dashboard, the docs, the OAuth-only MCP server, and
        // lookalikes get nothing.
        for host in [
            "usepylon.com",
            "app.usepylon.com",
            "app.eu.usepylon.com",
            "docs.usepylon.com",
            "mcp.usepylon.com",
            "api.usepylon.com.evil.example",
            "evilapi.usepylon.com",
            "api.us.usepylon.com",
        ] {
            assert!(providers_for_host(host).is_empty(), "{host}");
        }
    }

    #[test]
    fn pylon_api_uses_bearer_on_every_path_of_both_hosts() {
        for host in ["api.usepylon.com", "api.eu.usepylon.com"] {
            let injections = build_app_injections("pylon", host, "tok");
            assert_eq!(
                injections,
                vec![Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: "Bearer tok".to_string().into(),
                }],
                "{host}"
            );
            // Dedicated API hosts: no path prefix, so the installed rule is
            // the catch-all.
            let rules = build_app_injection_rules("pylon", host, "tok");
            assert_eq!(rules.len(), 1, "{host}");
            assert_eq!(rules[0].0, "*", "{host}");
            assert!(
                provider_matches_host_and_path("pylon", host, "/me"),
                "{host}"
            );
            assert!(
                provider_matches_host_and_path("pylon", host, "/issues/search"),
                "{host}"
            );
        }
        assert!(needs_access_token("pylon"));
        assert!(refresh_config("pylon").is_none());
        assert!(credential_headers("pylon").is_empty());
        assert!(credential_params("pylon").is_empty());
    }

    #[test]
    fn pylon_rewrites_the_upstream_host_to_the_stored_region() {
        // A US tenant: the documented default host, whichever host the
        // agent called.
        let us = serde_json::json!({"access_token": "tok", "region": "us"});
        assert_eq!(
            rewrite_host("pylon", &us, "api.usepylon.com"),
            Some("api.usepylon.com".to_string())
        );
        assert_eq!(
            rewrite_host("pylon", &us, "api.eu.usepylon.com"),
            Some("api.usepylon.com".to_string())
        );
        // An EU tenant: the EU host, even when the agent called the US one.
        let eu = serde_json::json!({"access_token": "tok", "region": "eu"});
        assert_eq!(
            rewrite_host("pylon", &eu, "api.usepylon.com"),
            Some("api.eu.usepylon.com".to_string())
        );
        assert_eq!(
            rewrite_host("pylon", &eu, "api.eu.usepylon.com"),
            Some("api.eu.usepylon.com".to_string())
        );
        // The connect form validates the region case- and whitespace-
        // insensitively but stores what was typed: the same value it
        // accepted must route to the same host here.
        for stored in [" EU ", "Eu", "eu\n"] {
            let creds = serde_json::json!({"access_token": "tok", "region": stored});
            assert_eq!(
                rewrite_host("pylon", &creds, "api.usepylon.com"),
                Some("api.eu.usepylon.com".to_string()),
                "{stored:?}"
            );
        }
    }

    #[test]
    fn pylon_rewrite_falls_back_to_us_and_never_to_an_arbitrary_host() {
        // The connect form only stores a normalized `us`/`eu`, but the
        // gateway must still fail safe on anything else in the database: a
        // stored value is never spliced into the host.
        for region in ["", "apac", "evil.example", "api.eu.usepylon.com"] {
            let creds = serde_json::json!({"access_token": "tok", "region": region});
            assert_eq!(
                rewrite_host("pylon", &creds, "api.usepylon.com"),
                Some("api.usepylon.com".to_string()),
                "{region:?}"
            );
        }
        // No region at all (or not a string): no rewrite, the request host
        // stands.
        let none = serde_json::json!({"access_token": "tok"});
        assert_eq!(rewrite_host("pylon", &none, "api.usepylon.com"), None);
        let bad = serde_json::json!({"access_token": "tok", "region": 7});
        assert_eq!(rewrite_host("pylon", &bad, "api.usepylon.com"), None);
    }

    // ── PagerDuty ──────────────────────────────────────────────────────
    #[test]
    fn providers_for_pagerduty_hosts() {
        assert_eq!(providers_for_host("api.pagerduty.com"), vec!["pagerduty"]);
        assert_eq!(
            providers_for_host("api.eu.pagerduty.com"),
            vec!["pagerduty"]
        );
        assert_eq!(
            provider_for_host("api.pagerduty.com"),
            Some(("pagerduty", "PagerDuty"))
        );
        // The Events API (routing key in the body, not this key), account
        // subdomains, the apex, and lookalikes get nothing.
        for host in [
            "events.pagerduty.com",
            "events.eu.pagerduty.com",
            "acme.pagerduty.com",
            "acme.eu.pagerduty.com",
            "pagerduty.com",
            "app.pagerduty.com",
            "api.pagerduty.com.evil.example",
            "evilapi.pagerduty.com",
        ] {
            assert!(providers_for_host(host).is_empty(), "{host}");
        }
    }

    #[test]
    fn pagerduty_uses_token_scheme_on_both_hosts() {
        for host in ["api.pagerduty.com", "api.eu.pagerduty.com"] {
            let expected = vec![Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Token token=tok".to_string().into(),
            }];
            assert_eq!(build_app_injections("pagerduty", host, "tok"), expected);
            let rules = build_app_injection_rules("pagerduty", host, "tok");
            assert_eq!(rules, vec![("*".to_string(), expected)], "{host}");
            assert!(provider_matches_host_and_path(
                "pagerduty",
                host,
                "/incidents"
            ));
        }
        assert!(needs_access_token("pagerduty"));
        assert!(refresh_config("pagerduty").is_none());
        assert!(credential_headers("pagerduty").is_empty());
    }

    #[test]
    fn pagerduty_rewrites_to_the_stored_region_and_fails_safe_to_us() {
        for (stored, want) in [
            ("us", "api.pagerduty.com"),
            ("eu", "api.eu.pagerduty.com"),
            (" EU ", "api.eu.pagerduty.com"),
            ("", "api.pagerduty.com"),
            ("evil.example", "api.pagerduty.com"),
            ("api.eu.pagerduty.com", "api.pagerduty.com"),
        ] {
            let creds = serde_json::json!({"access_token": "tok", "region": stored});
            for called in ["api.pagerduty.com", "api.eu.pagerduty.com"] {
                assert_eq!(
                    rewrite_host("pagerduty", &creds, called),
                    Some(want.to_string()),
                    "{stored:?} via {called}"
                );
            }
        }
        let none = serde_json::json!({"access_token": "tok"});
        assert_eq!(rewrite_host("pagerduty", &none, "api.pagerduty.com"), None);
    }

    // ── Coralogix ──────────────────────────────────────────────────────
    #[test]
    fn providers_for_coralogix_hosts() {
        for host in [
            "api.us1.coralogix.com",
            "api.us2.coralogix.com",
            "api.eu2.coralogix.com",
            "api.ap3.coralogix.com",
            "api.cx498.coralogix.com",
            "api.coralogix.us",
            "api.coralogix.com",
            "ng-api-http.cx498.coralogix.com",
            "ng-api-http.coralogix.us",
        ] {
            assert_eq!(providers_for_host(host), vec!["coralogix"], "{host}");
        }
        // Team web apps, ingestion, the apex, and lookalikes get nothing.
        for host in [
            "acme.app.cx498.coralogix.com",
            "acme.coralogix.com",
            "acme.app.coralogix.us",
            "ingress.us2.coralogix.com",
            "ingress.cx498.coralogix.com",
            "coralogix.com",
            "api.us9.coralogix.com",
            "api.gov1.coralogixgov.us",
            "api.us2.coralogix.com.evil.example",
        ] {
            assert!(providers_for_host(host).is_empty(), "{host}");
        }
    }

    // Coralogix API hosts the rewrite tests call.
    const CORALOGIX_US2: &str = "api.us2.coralogix.com";
    const CORALOGIX_LEGACY_CX498: &str = "api.cx498.coralogix.com";
    const CORALOGIX_LEGACY_EU1: &str = "api.eu1.coralogix.com";

    #[test]
    fn coralogix_uses_bearer_and_rewrites_to_the_stored_region() {
        let injections = build_app_injections("coralogix", "api.us2.coralogix.com", "tok");
        assert_eq!(
            injections,
            vec![Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer tok".to_string().into(),
            }]
        );
        assert!(needs_access_token("coralogix"));
        assert!(refresh_config("coralogix").is_none());
        for (stored, want) in [
            ("us2", "api.us2.coralogix.com"),
            (" EU2 ", "api.eu2.coralogix.com"),
            ("us2.coralogix.com", "api.us2.coralogix.com"),
            ("ap1", "api.ap1.coralogix.com"),
        ] {
            let creds = serde_json::json!({"access_token": "tok", "region": stored});
            // A legacy host the agent called still lands on the region.
            for called in [CORALOGIX_LEGACY_CX498, CORALOGIX_LEGACY_EU1] {
                assert_eq!(
                    rewrite_host("coralogix", &creds, called),
                    Some(want.to_string()),
                    "{stored:?} via {called}"
                );
            }
        }
    }

    #[test]
    fn coralogix_rewrite_never_builds_a_host_from_an_unknown_region() {
        for region in ["", "us9", "evil.example", "us2.evil.example", "gov1"] {
            let creds = serde_json::json!({"access_token": "tok", "region": region});
            assert_eq!(
                rewrite_host("coralogix", &creds, CORALOGIX_US2),
                None,
                "{region:?}"
            );
        }
    }

    // ── Dripify ────────────────────────────────────────────────────────
    #[test]
    fn dripify_injects_x_api_key_on_the_api_host_and_the_mcp_path() {
        assert_eq!(providers_for_host("api.dripify.com"), vec!["dripify"]);
        assert_eq!(providers_for_host("app.dripify.com"), vec!["dripify"]);
        // The key rides a credential header, never Authorization.
        assert!(!needs_access_token("dripify"));
        let headers = credential_headers("dripify");
        assert_eq!(headers.len(), 1);
        assert_eq!(headers[0].credential_field, "access_token");
        assert_eq!(headers[0].header_name, "X-Api-Key");
        assert!(refresh_config("dripify").is_none());
        // Every path of the Open API host, only the MCP path of the web app's.
        // Neither rule injects an Authorization header of its own.
        for (host, pattern) in [
            ("api.dripify.com", "*"),
            ("app.dripify.com", "/api/v1/mcp/*"),
        ] {
            assert_eq!(
                build_app_injection_rules("dripify", host, "tok"),
                vec![(pattern.to_string(), vec![])],
                "{host}"
            );
        }
        for path in ["/api/v1/mcp", "/api/v1/mcp/"] {
            assert!(
                provider_matches_host_and_path("dripify", "app.dripify.com", path),
                "{path}"
            );
        }
        // The web app on the same host never carries the key.
        for path in ["/", "/login", "/api/v1/campaigns", "/api/v1/mcpx"] {
            assert!(
                !provider_matches_host_and_path("dripify", "app.dripify.com", path),
                "{path}"
            );
        }
        // The legacy web-app host, the marketing site, and lookalikes get nothing.
        for host in [
            "app.dripify.io",
            "dripify.com",
            "www.dripify.com",
            "help.dripify.com",
            "api.dripify.io",
            "api.dripify.com.evil.example",
            "evilapi.dripify.com",
        ] {
            assert!(providers_for_host(host).is_empty(), "{host}");
        }
    }

    // ── HeyReach ───────────────────────────────────────────────────────
    #[test]
    fn heyreach_injects_x_api_key_on_the_public_api_only() {
        assert_eq!(providers_for_host("api.heyreach.io"), vec!["heyreach"]);
        // The key rides a credential header, never Authorization, and it is
        // the trimmed copy the connect handler stores.
        assert!(!needs_access_token("heyreach"));
        let headers = credential_headers("heyreach");
        assert_eq!(headers.len(), 1);
        assert_eq!(headers[0].credential_field, "access_token");
        assert_eq!(headers[0].header_name, "X-API-KEY");
        assert!(refresh_config("heyreach").is_none());
        assert_eq!(
            build_app_injection_rules("heyreach", "api.heyreach.io", "tok"),
            vec![("/api/public/*".to_string(), vec![])],
        );
        for path in [
            "/api/public/auth/CheckApiKey",
            "/api/public/campaign/GetAll",
            "/api/public/li_account/GetAll",
            "/api/public/campaign/GetById?campaignId=1",
        ] {
            assert!(
                provider_matches_host_and_path("heyreach", "api.heyreach.io", path),
                "{path}"
            );
        }
        // HeyReach's own web app backend shares the host and never carries
        // the key.
        for path in [
            "/",
            "/UserConfiguration/GetAllExtended",
            "/api/WhiteLabel/WhiteLabelThemeConfig",
            "/api/TokenAuth/Authenticate",
            "/api/publicx/campaign/GetAll",
        ] {
            assert!(
                !provider_matches_host_and_path("heyreach", "api.heyreach.io", path),
                "{path}"
            );
        }
        // The web app, the marketing site, the live-updates host and
        // lookalikes get nothing.
        for host in [
            "app.heyreach.io",
            "heyreach.io",
            "www.heyreach.io",
            "live-updates.heyreach.io",
            "api.heyreach.com",
            "api.heyreach.io.evil.example",
            "evilapi.heyreach.io",
        ] {
            assert!(providers_for_host(host).is_empty(), "{host}");
        }
    }

    // ── Onyx ───────────────────────────────────────────────────────────
    #[test]
    fn onyx_injects_only_on_the_api_and_mcp_paths() {
        assert_eq!(providers_for_host("cloud.onyx.app"), vec!["onyx"]);
        for path in [
            "/api/me",
            "/api/search",
            "/api/chat/send-chat-message",
            "/mcp/",
            "/mcp/x",
        ] {
            assert!(
                provider_matches_host_and_path("onyx", "cloud.onyx.app", path),
                "{path}"
            );
        }
        // The web app on the same host never carries the key.
        for path in [
            "/",
            "/chat",
            "/admin/api-key",
            "/apiary",
            "/mcpx",
            "/_next/static/x.js",
        ] {
            assert!(
                !provider_matches_host_and_path("onyx", "cloud.onyx.app", path),
                "{path}"
            );
        }
        let rules = build_app_injection_rules("onyx", "cloud.onyx.app", "tok");
        let patterns: Vec<_> = rules.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(patterns, vec!["/api/*", "/mcp/*"]);
        for (_, injections) in &rules {
            assert_eq!(
                injections,
                &vec![Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: "Bearer tok".to_string().into(),
                }]
            );
        }
        for host in [
            "onyx.app",
            "docs.onyx.app",
            "acme.onyx.app",
            "cloud.onyx.app.evil.example",
        ] {
            assert!(providers_for_host(host).is_empty(), "{host}");
        }
        assert!(refresh_config("onyx").is_none());
    }

    // ── Twilio ─────────────────────────────────────────────────────────
    #[test]
    fn twilio_covers_every_product_in_every_region() {
        let rules = provider_by_id("twilio").unwrap().host_rules;
        assert_eq!(rules.len(), TWILIO_PRODUCTS.len() * 3);
        for product in TWILIO_PRODUCTS {
            for host in [
                format!("{product}.twilio.com"),
                format!("{product}.dublin.ie1.twilio.com"),
                format!("{product}.sydney.au1.twilio.com"),
            ] {
                assert_eq!(providers_for_host(&host), vec!["twilio"], "{host}");
                assert_eq!(twilio_product_of(&host), Some(*product), "{host}");
            }
        }
    }

    #[test]
    fn twilio_sends_the_stored_pair_as_basic() {
        let rules = build_app_injection_rules("twilio", "api.twilio.com", "SKabc:s3cret");
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].0, "*");
        assert_eq!(
            rules[0].1,
            vec![Injection::SetHeader {
                name: "authorization".to_string(),
                // base64("SKabc:s3cret")
                value: "Basic U0thYmM6czNjcmV0".to_string().into(),
            }]
        );
        assert!(needs_access_token("twilio"));
        assert!(refresh_config("twilio").is_none());
    }

    #[test]
    fn twilio_never_matches_non_api_hosts() {
        for host in [
            "twilio.com",
            "www.twilio.com",
            "console.twilio.com",
            "status.twilio.com",
            "acme-1234.twil.io",
            "media.twiliocdn.com",
            "api.twilio.com.evil.example",
            "evil.api.twilio.com",
            "api.ashburn.us1.twilio.com",
            "api.tokyo.jp1.twilio.com",
        ] {
            assert!(providers_for_host(host).is_empty(), "{host}");
            assert_eq!(twilio_product_of(host), None, "{host}");
        }
    }

    #[test]
    fn twilio_rewrites_to_the_connections_region() {
        let rw = |region: &str, host: &str| {
            rewrite_host("twilio", &serde_json::json!({ "region": region }), host)
        };
        assert_eq!(
            rw("ie1", "api.twilio.com").as_deref(),
            Some("api.dublin.ie1.twilio.com")
        );
        assert_eq!(
            rw(" AU1 ", "messaging.twilio.com").as_deref(),
            Some("messaging.sydney.au1.twilio.com")
        );
        // A US connection pulls an agent's regional call back to US1.
        assert_eq!(
            rw("us1", "verify.dublin.ie1.twilio.com").as_deref(),
            Some("verify.twilio.com")
        );
        // Unknown region: US1, never a host built from the stored value.
        assert_eq!(
            rw("evil.example", "api.twilio.com").as_deref(),
            Some("api.twilio.com")
        );
        // Not a known product host: no rewrite.
        assert_eq!(rw("ie1", "console.twilio.com"), None);
        // No region stored: no rewrite.
        assert_eq!(
            rewrite_host("twilio", &serde_json::json!({}), "api.twilio.com"),
            None
        );
    }

    #[test]
    fn zendesk_is_host_gated_bearer_on_api_path() {
        assert_eq!(
            provider_for_host_and_path("acme.zendesk.com", "/api/v2/tickets"),
            Some(("zendesk", "Zendesk"))
        );
        assert_eq!(
            credential_host_field("zendesk", "acme.zendesk.com"),
            Some("instance_host")
        );
        assert!(is_host_bound("zendesk"));
        assert!(refresh_config("zendesk").is_some());
        let injections = build_app_injections("zendesk", "acme.zendesk.com", "zd_token");
        assert_eq!(
            injections,
            vec![Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer zd_token".to_string().into(),
            }]
        );
    }

    #[test]
    fn zendesk_refreshes_on_the_connections_own_account() {
        let config = refresh_config("zendesk").expect("zendesk refreshes");
        let at = |host: &str| {
            config.endpoint_for_connection(&serde_json::json!({ "instance_host": host }))
        };
        assert_eq!(
            at("acme.zendesk.com").as_deref(),
            Some("https://acme.zendesk.com/oauth/tokens")
        );
        assert_eq!(
            at(" ACME-2.Zendesk.com ").as_deref(),
            Some("https://acme-2.zendesk.com/oauth/tokens")
        );
        // Anything but one label under .zendesk.com is refused, never sent
        // to a fallback: the client secret travels with this request.
        for bad in [
            "evil.test",
            "zendesk.com",
            ".zendesk.com",
            "a.b.zendesk.com",
            "acme.zendesk.com.evil.test",
            "acme.zendesk.com:8443",
            "acme.zendesk.com/x",
            "-acme.zendesk.com",
            "acme-.zendesk.com",
            "ac_me.zendesk.com",
            "acme%2eevil.zendesk.com",
        ] {
            assert_eq!(at(bad), None, "{bad}");
        }
        assert_eq!(
            config.endpoint_for_connection(&serde_json::json!({})),
            None,
            "no stored host, no refresh"
        );
        // A stored token_endpoint never overrides the per-account rule.
        assert_eq!(
            config
                .endpoint_for_connection(&serde_json::json!({
                    "instance_host": "acme.zendesk.com",
                    "token_endpoint": "https://evil.test/token",
                }))
                .as_deref(),
            Some("https://acme.zendesk.com/oauth/tokens")
        );
    }

    #[test]
    fn rotating_lifetime_providers_have_a_complete_json_lifecycle() {
        let mut configured = 0;
        for app in all_providers() {
            let Some(config) = app.refresh else { continue };
            let Some(lifetimes) = config.requested_lifetimes else {
                continue;
            };
            configured += 1;
            assert_eq!(app.provider, "zendesk");
            assert!(matches!(config.endpoint, TokenEndpoint::Tenant(_)));
            assert!(matches!(config.body_format, TokenBodyFormat::Json));
            assert!(matches!(config.client_auth, ClientCredentialMethod::Body));
            assert_eq!(lifetimes.access_secs, 1800);
            assert_eq!(lifetimes.refresh_secs, 2592000);
            assert!(lifetimes.refresh_secs > lifetimes.access_secs);
        }
        assert_eq!(
            configured, 1,
            "Zendesk must request expiring rotating tokens"
        );
    }

    #[test]
    fn zendesk_suffix_no_false_positives() {
        assert!(providers_for_host("zendesk.com").is_empty());
        assert!(providers_for_host("myzendesk.com").is_empty());
        assert!(providers_for_host("acme.zendesk.com.evil.test").is_empty());
        assert_eq!(
            provider_for_host_and_path("acme.zendesk.com", "/hc/en-us"),
            None
        );
    }

    #[test]
    fn providers_for_zoho_crm_host() {
        assert_eq!(providers_for_host("www.zohoapis.com"), vec!["zoho-crm"]);
    }

    #[test]
    fn zoho_crm_injects_its_oauthtoken_scheme() {
        let rules = build_app_injection_rules("zoho-crm", "www.zohoapis.com", "tok-1");
        assert_eq!(rules.len(), 1);
        match &rules[0].1[..] {
            [Injection::SetHeader { name, value }] => {
                assert_eq!(name, "authorization");
                assert_eq!(value, "Zoho-oauthtoken tok-1");
            }
            other => panic!("expected one auth header injection, got {other:?}"),
        }
    }

    #[test]
    fn zoho_crm_refresh_uses_form_body_credentials() {
        let config = refresh_config("zoho-crm").expect("zoho-crm should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
        assert!(matches!(config.client_auth, ClientCredentialMethod::Body));
    }

    #[test]
    fn provider_for_host_fireflies() {
        let result = provider_for_host("api.fireflies.ai");
        assert_eq!(result, Some(("fireflies", "Fireflies")));
    }

    #[test]
    fn fireflies_api_uses_bearer() {
        let injections = build_app_injections("fireflies", "api.fireflies.ai", "ff_test123");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer ff_test123".to_string().into(),
            }
        );
    }

    #[test]
    fn fireflies_has_no_refresh_config() {
        assert!(refresh_config("fireflies").is_none());
    }

    #[test]
    fn fireflies_injects_on_both_graphql_and_mcp() {
        // A single host rule (path_prefix: None) covers both API surfaces.
        assert!(provider_matches_host_and_path(
            "fireflies",
            "api.fireflies.ai",
            "/graphql"
        ));
        assert!(provider_matches_host_and_path(
            "fireflies",
            "api.fireflies.ai",
            "/mcp"
        ));
    }

    // ── Context.dev ────────────────────────────────────────────────────
    #[test]
    fn context_dev_injects_on_its_api_hosts_and_the_mcp_path_only() {
        assert!(refresh_config("context-dev").is_none());
        // Every path of the API and shortcut hosts, only the MCP path of the
        // MCP host.
        for (host, pattern) in [
            ("api.context.dev", "*"),
            ("r.context.dev", "*"),
            ("s.context.dev", "*"),
            ("mcp.context.dev", "/mcp/*"),
        ] {
            assert_eq!(providers_for_host(host), vec!["context-dev"], "{host}");
            assert_eq!(
                build_app_injection_rules("context-dev", host, "ctxt_secret_tok"),
                vec![(
                    pattern.to_string(),
                    vec![Injection::SetHeader {
                        name: "authorization".to_string(),
                        value: "Bearer ctxt_secret_tok".to_string().into(),
                    }]
                )],
                "{host}"
            );
        }
        for path in ["/mcp", "/mcp/"] {
            assert!(
                provider_matches_host_and_path("context-dev", "mcp.context.dev", path),
                "{path}"
            );
        }
        // Context.dev's OAuth server on the same host never carries the key.
        for path in [
            "/",
            "/authorize",
            "/token",
            "/register",
            "/.well-known/oauth-authorization-server",
            "/mcpx",
        ] {
            assert!(
                !provider_matches_host_and_path("context-dev", "mcp.context.dev", path),
                "{path}"
            );
        }
        // The dashboard, the docs, the marketing site, and lookalikes get nothing.
        for host in [
            "www.context.dev",
            "docs.context.dev",
            "context.dev",
            "api.context.dev.evil.example",
            "evilapi.context.dev",
        ] {
            assert!(providers_for_host(host).is_empty(), "{host}");
        }
    }

    // ── Tavily ─────────────────────────────────────────────────────────
    #[test]
    fn tavily_injects_on_the_api_host_and_the_mcp_path_only() {
        assert_eq!(providers_for_host("api.tavily.com"), vec!["tavily"]);
        assert_eq!(providers_for_host("mcp.tavily.com"), vec!["tavily"]);
        assert!(refresh_config("tavily").is_none());
        // Every path of the API host, only the MCP path of the MCP host.
        for (host, pattern) in [("api.tavily.com", "*"), ("mcp.tavily.com", "/mcp/*")] {
            assert_eq!(
                build_app_injection_rules("tavily", host, "tvly-tok"),
                vec![(
                    pattern.to_string(),
                    vec![Injection::SetHeader {
                        name: "authorization".to_string(),
                        value: "Bearer tvly-tok".to_string().into(),
                    }]
                )],
                "{host}"
            );
        }
        for path in ["/mcp", "/mcp/"] {
            assert!(
                provider_matches_host_and_path("tavily", "mcp.tavily.com", path),
                "{path}"
            );
        }
        // Tavily's OAuth server on the same host never carries the key.
        for path in [
            "/",
            "/authorize",
            "/token",
            "/register",
            "/.well-known/oauth-authorization-server",
            "/mcpx",
        ] {
            assert!(
                !provider_matches_host_and_path("tavily", "mcp.tavily.com", path),
                "{path}"
            );
        }
        // The dashboard, the docs, the marketing site, and lookalikes get nothing.
        for host in [
            "app.tavily.com",
            "docs.tavily.com",
            "tavily.com",
            "www.tavily.com",
            "api.tavily.com.evil.example",
            "evilapi.tavily.com",
        ] {
            assert!(providers_for_host(host).is_empty(), "{host}");
        }
    }

    // ── HubSpot ─────────────────────────────────────────────────────

    #[test]
    fn providers_for_hubspot_legacy_host() {
        assert_eq!(providers_for_host("api.hubapi.com"), vec!["hubspot"]);
    }

    #[test]
    fn providers_for_hubspot_new_host() {
        assert_eq!(providers_for_host("api.hubspot.com"), vec!["hubspot"]);
    }

    #[test]
    fn provider_for_host_hubspot() {
        let result = provider_for_host("api.hubapi.com");
        assert_eq!(result, Some(("hubspot", "HubSpot")));
    }

    #[test]
    fn hubspot_api_uses_bearer() {
        let injections = build_app_injections("hubspot", "api.hubapi.com", "test_token_abc");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer test_token_abc".to_string().into(),
            }
        );
    }

    #[test]
    fn hubspot_new_host_uses_bearer() {
        let injections = build_app_injections("hubspot", "api.hubspot.com", "test_token_abc");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer test_token_abc".to_string().into(),
            }
        );
    }

    #[test]
    fn hubspot_refresh_uses_form_body_format() {
        let config = refresh_config("hubspot").expect("hubspot should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
    }

    // ── Apollo.io ────────────────────────────────────────────────────

    #[test]
    fn providers_for_apollo_host() {
        assert_eq!(providers_for_host("api.apollo.io"), vec!["apollo-io"]);
    }

    #[test]
    fn provider_for_host_apollo() {
        assert_eq!(
            provider_for_host("api.apollo.io"),
            Some(("apollo-io", "Apollo.io"))
        );
    }

    #[test]
    fn apollo_sends_no_authorization_header() {
        // Apollo rejects an API key presented as a Bearer token, so the key
        // must ride `x-api-key` alone: no strategy injection, no token
        // resolution.
        assert!(build_app_injections("apollo-io", "api.apollo.io", "k").is_empty());
        assert!(!needs_access_token("apollo-io"));
    }

    #[test]
    fn apollo_api_key_maps_to_x_api_key_header() {
        let headers = credential_headers("apollo-io");
        assert_eq!(headers.len(), 1);
        assert_eq!(headers[0].credential_field, "apiKey");
        assert_eq!(headers[0].header_name, "x-api-key");
    }

    #[test]
    fn apollo_does_not_match_web_app_host() {
        // The OAuth token endpoint lives on app.apollo.io; agents never call
        // it, so the gateway must not inject credentials there.
        assert!(providers_for_host("app.apollo.io").is_empty());
        assert!(providers_for_host("apollo.io").is_empty());
    }

    #[test]
    fn apollo_has_no_refresh_config() {
        // API-key connections never expire, so there is nothing to refresh.
        assert!(refresh_config("apollo-io").is_none());
    }

    // ── PostHog ──────────────────────────────────────────────────────

    #[test]
    fn providers_for_posthog_hosts() {
        assert_eq!(providers_for_host("us.posthog.com"), vec!["posthog"]);
        assert_eq!(providers_for_host("eu.posthog.com"), vec!["posthog"]);
        assert_eq!(providers_for_host("app.posthog.com"), vec!["posthog"]);
    }

    #[test]
    fn posthog_uses_bearer_in_both_regions() {
        for host in ["us.posthog.com", "eu.posthog.com", "app.posthog.com"] {
            assert_eq!(
                build_app_injections("posthog", host, "phx_abc"),
                vec![Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: "Bearer phx_abc".to_string().into(),
                }]
            );
        }
    }

    #[test]
    fn posthog_leaves_public_capture_hosts_alone() {
        assert!(providers_for_host("us.i.posthog.com").is_empty());
        assert!(providers_for_host("eu.i.posthog.com").is_empty());
        assert!(providers_for_host("oauth.posthog.com").is_empty());
    }

    #[test]
    fn posthog_has_no_refresh_config() {
        // API-key connections never expire, so there is nothing to refresh.
        assert!(refresh_config("posthog").is_none());
    }

    // ── Clay ─────────────────────────────────────────────────────────

    #[test]
    fn providers_for_clay_host() {
        assert_eq!(providers_for_host("api.clay.com"), vec!["clay"]);
        assert!(providers_for_host("app.clay.com").is_empty());
    }

    #[test]
    fn clay_sends_no_authorization_header() {
        assert!(build_app_injections("clay", "api.clay.com", "k").is_empty());
        assert!(!needs_access_token("clay"));
    }

    #[test]
    fn clay_key_maps_to_clay_api_key_header() {
        let headers = credential_headers("clay");
        assert_eq!(headers.len(), 1);
        assert_eq!(headers[0].credential_field, "apiKey");
        assert_eq!(headers[0].header_name, "clay-api-key");
    }

    // ── Linear ───────────────────────────────────────────────────────

    #[test]
    fn providers_for_linear_host() {
        assert_eq!(providers_for_host("api.linear.app"), vec!["linear"]);
    }

    #[test]
    fn provider_for_host_linear() {
        let result = provider_for_host("api.linear.app");
        assert_eq!(result, Some(("linear", "Linear")));
    }

    #[test]
    fn linear_api_uses_bearer() {
        let injections = build_app_injections("linear", "api.linear.app", "lin_oauth_test");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer lin_oauth_test".to_string().into(),
            }
        );
    }

    #[test]
    fn linear_refresh_uses_form_body_format() {
        let config = refresh_config("linear").expect("linear should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
    }

    #[test]
    fn linear_does_not_match_other_linear_hosts() {
        assert!(providers_for_host("linear.app").is_empty());
        assert!(providers_for_host("linear.com").is_empty());
    }

    // ── Fathom ──────────────────────────────────────────────────────

    #[test]
    fn providers_for_fathom_host() {
        assert_eq!(providers_for_host("api.fathom.ai"), vec!["fathom"]);
    }

    #[test]
    fn provider_for_host_fathom() {
        let result = provider_for_host("api.fathom.ai");
        assert_eq!(result, Some(("fathom", "Fathom")));
    }

    #[test]
    fn fathom_api_uses_bearer() {
        let injections = build_app_injections("fathom", "api.fathom.ai", "test_token_abc");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer test_token_abc".to_string().into(),
            }
        );
    }

    #[test]
    fn fathom_refresh_uses_form_body_format() {
        let config = refresh_config("fathom").expect("fathom should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
        assert!(matches!(config.client_auth, ClientCredentialMethod::Body));
    }

    #[test]
    fn fathom_needs_access_token() {
        assert!(needs_access_token("fathom"));
    }

    #[test]
    fn fathom_no_false_positives() {
        assert!(providers_for_host("fathom.ai").is_empty());
        assert!(providers_for_host("fathom.video").is_empty());
        assert!(providers_for_host("www.fathom.ai").is_empty());
    }

    // ── Attio ─────────────────────────────────────────────────────────

    #[test]
    fn providers_for_attio_host() {
        assert_eq!(providers_for_host("api.attio.com"), vec!["attio"]);
    }

    #[test]
    fn provider_for_host_attio() {
        let result = provider_for_host("api.attio.com");
        assert_eq!(result, Some(("attio", "Attio")));
    }

    #[test]
    fn attio_api_uses_bearer() {
        let injections = build_app_injections("attio", "api.attio.com", "test_token");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer test_token".to_string().into(),
            }
        );
    }

    #[test]
    fn attio_does_not_match_other_attio_hosts() {
        assert!(providers_for_host("attio.com").is_empty());
        assert!(providers_for_host("app.attio.com").is_empty());
    }

    // ── X (Twitter) ─────────────────────────────────────────────────

    #[test]
    fn providers_for_x_api_host() {
        assert_eq!(providers_for_host("api.x.com"), vec!["x"]);
    }

    #[test]
    fn provider_for_host_x() {
        let result = provider_for_host("api.x.com");
        assert_eq!(result, Some(("x", "X")));
    }

    #[test]
    fn x_api_uses_bearer() {
        let injections = build_app_injections("x", "api.x.com", "test_token_abc");
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer test_token_abc".to_string().into(),
            }
        );
    }

    #[test]
    fn x_refresh_uses_form_and_basic_auth() {
        let config = refresh_config("x").expect("x should have refresh config");
        assert!(matches!(config.body_format, TokenBodyFormat::Form));
        assert!(matches!(
            config.client_auth,
            ClientCredentialMethod::BasicAuth
        ));
    }

    #[test]
    fn x_needs_access_token() {
        assert!(needs_access_token("x"));
    }

    #[test]
    fn x_no_false_positives() {
        assert!(providers_for_host("x.com").is_empty());
        assert!(providers_for_host("twitter.com").is_empty());
        assert!(providers_for_host("www.twitter.com").is_empty());
    }

    /// A token endpoint that accepts the connection and never answers must
    /// not hold the caller (and the cross-instance refresh lock it holds)
    /// forever: the exchange gives up at `REFRESH_REQUEST_TIMEOUT`.
    #[tokio::test(start_paused = true)]
    async fn a_hung_token_endpoint_is_abandoned_at_the_request_timeout() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                held.push(socket);
            }
        });
        let token_url: &'static str = Box::leak(format!("http://{addr}/token").into_boxed_str());
        let config = RefreshConfig {
            endpoint: TokenEndpoint::Fixed {
                url: token_url,
                alternates: &[],
            },
            requested_lifetimes: None,
            client_id_env: "ONECLI_TIMEOUT_TEST_UNSET_ID",
            client_secret_env: "ONECLI_TIMEOUT_TEST_UNSET_SECRET",
            body_format: TokenBodyFormat::Form,
            client_auth: ClientCredentialMethod::Body,
            max_lifetime_secs: None,
            stale_token_error_codes: &[],
        };

        let started = tokio::time::Instant::now();
        // The outer bound only exists so a missing timeout fails the test
        // instead of hanging it.
        let outcome = tokio::time::timeout(
            REFRESH_REQUEST_TIMEOUT * 4,
            refresh_access_token(
                &config,
                "rt",
                Some("id"),
                Some("secret"),
                &serde_json::json!({}),
                None,
            ),
        )
        .await
        .expect("the request timeout fired before the outer bound");
        let elapsed = started.elapsed();

        // The error text cannot say why (the source chain is flattened into
        // the message), so the clock does: a refused or broken connection
        // fails at once, only the request timeout fails at exactly its mark.
        outcome.expect_err("a hung endpoint yields no token");
        assert!(
            elapsed >= REFRESH_REQUEST_TIMEOUT,
            "gave up early: {elapsed:?}"
        );
        assert!(
            elapsed < REFRESH_REQUEST_TIMEOUT + std::time::Duration::from_secs(1),
            "gave up late: {elapsed:?}"
        );
    }

    // ── Refusals only a reconnect fixes (`CredentialRevoked`) ────────────

    fn is_revoked(e: &anyhow::Error) -> bool {
        e.is::<CredentialRevoked>()
    }

    /// Token endpoint answers, as Google's service-account endpoint, MongoDB
    /// Atlas and RFC 6749 document them: only a dead credential is a
    /// reconnect. The clock, a rate limit, an admin setting or an outage
    /// never are.
    #[test]
    fn a_token_endpoint_refusal_is_permanent_only_for_a_dead_credential() {
        use reqwest::StatusCode;
        use serde_json::json;
        let permanent = |client, status, body: serde_json::Value| {
            is_revoked(&token_endpoint_error("mint", client, status, &body))
        };
        let conn = TokenClient::Connection;
        let app = TokenClient::App;
        let bad_request = StatusCode::BAD_REQUEST;

        // A deleted, disabled or expired key (Google: "Invalid JWT
        // Signature."), a revoked refresh token.
        let revoked_key =
            json!({ "error": "invalid_grant", "error_description": "Invalid JWT Signature." });
        assert!(permanent(conn, bad_request, revoked_key.clone()));
        assert!(permanent(
            app,
            bad_request,
            json!({ "error": "invalid_grant" })
        ));
        // The gateway's clock is wrong, not the key.
        let skew = json!({
            "error": "invalid_grant",
            "error_description": "Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe. Check your iat and exp values in the JWT claim."
        });
        assert!(!permanent(conn, bad_request, skew));

        // The connection's own client is dead: a rotated Atlas secret, a
        // deleted or disabled Google client, a bare 401.
        let unauthorized = StatusCode::UNAUTHORIZED;
        for code in ["invalid_client", "deleted_client", "disabled_client"] {
            assert!(
                permanent(conn, unauthorized, json!({ "error": code })),
                "{code}"
            );
            // The OAuth app is a configuration problem a reconnect, which
            // uses the same app, cannot fix.
            assert!(
                !permanent(app, unauthorized, json!({ "error": code })),
                "{code}"
            );
        }
        assert!(permanent(conn, unauthorized, serde_json::Value::Null));
        assert!(!permanent(app, unauthorized, serde_json::Value::Null));
        // Bodies the live endpoints returned for a deleted or wrong secret:
        // Navan's (no RFC 6749 code), MongoDB Atlas's, Google's for a
        // service account that no longer exists.
        let navan = json!({ "status": 401, "error": "Unauthorized", "message": "Unauthorized" });
        assert!(permanent(conn, unauthorized, navan));
        let atlas = json!({ "error": "invalid_client", "error_description": "Invalid credentials provided" });
        assert!(permanent(conn, unauthorized, atlas));
        let google_gone = json!({
            "error": "invalid_grant",
            "error_description": "Invalid grant: account not found"
        });
        assert!(permanent(conn, bad_request, google_gone));
        // A provider's own wording on anything but a 401 says nothing.
        assert!(!permanent(
            conn,
            StatusCode::TOO_MANY_REQUESTS,
            json!({ "error": "Too Many Requests" })
        ));

        // An IP access list (Atlas) or domain-wide delegation (Google)
        // setting: an admin fixes it, a reconnect does not.
        assert!(!permanent(
            conn,
            bad_request,
            json!({ "error": "access_denied" })
        ));
        assert!(!permanent(
            conn,
            unauthorized,
            json!({ "error": "unauthorized_client" })
        ));
        // Passing failures.
        for (status, body) in [
            (
                StatusCode::TOO_MANY_REQUESTS,
                json!({ "error": "rate_limited" }),
            ),
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "server_error" }),
            ),
            (
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "error": "temporarily_unavailable" }),
            ),
            (StatusCode::BAD_GATEWAY, serde_json::Value::Null),
        ] {
            assert!(!permanent(conn, status, body.clone()), "{status} {body}");
        }
    }

    /// GitHub's documented answers to an installation-token mint, with the
    /// messages it really sends.
    #[test]
    fn a_github_mint_refusal_is_permanent_only_for_a_dead_installation_or_key() {
        use reqwest::StatusCode;
        for (status, message, permanent) in [
            // Uninstalled, or reinstalled under a new id.
            (StatusCode::NOT_FOUND, "Not Found", true),
            // The app's key was rotated or deleted.
            (
                StatusCode::UNAUTHORIZED,
                "A JSON web token could not be decoded",
                true,
            ),
            (StatusCode::UNAUTHORIZED, "Bad credentials", true),
            // The gateway's clock is out of step: Octokit retries these.
            (
                StatusCode::UNAUTHORIZED,
                "'Expiration time' claim ('exp') must be a numeric value representing the future time at which the assertion expires",
                false,
            ),
            (
                StatusCode::UNAUTHORIZED,
                "'Issued at' claim ('iat') must be an Integer representing the time that the assertion was issued",
                false,
            ),
            (
                StatusCode::FORBIDDEN,
                "This installation has been suspended",
                true,
            ),
            // Primary and secondary rate limits: wait, never reconnect.
            (
                StatusCode::FORBIDDEN,
                "API rate limit exceeded for installation ID 1.",
                false,
            ),
            (
                StatusCode::FORBIDDEN,
                "You have exceeded a secondary rate limit.",
                false,
            ),
            (StatusCode::TOO_MANY_REQUESTS, "", false),
            // A repository the installation cannot reach.
            (
                StatusCode::UNPROCESSABLE_ENTITY,
                "There is at least one repository that does not exist or is not accessible to the parent installation.",
                false,
            ),
            (StatusCode::BAD_GATEWAY, "", false),
        ] {
            assert_eq!(
                github_mint_refusal_is_permanent(status, message),
                permanent,
                "{status} {message}"
            );
        }
    }

    /// A one-shot HTTP endpoint answering every request with `status` and
    /// `body`, recording the request bodies it was sent.
    async fn stub_endpoint(
        status: u16,
        body: &'static str,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        stub_endpoint_answering(move |_| (status, "application/json", body)).await
    }

    /// [`stub_endpoint`], answering each request by its head (the request
    /// line and headers) with a status, a content type and a body.
    async fn stub_endpoint_answering(
        answer: impl Fn(&str) -> (u16, &'static str, &'static str) + Send + 'static,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = std::sync::Arc::clone(&seen);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = Vec::new();
                let mut buf = [0u8; 4096];
                let mut request_head = String::new();
                // One small request per connection: headers, then a body of
                // `content-length` bytes.
                loop {
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    request.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&request);
                    if let Some((head, rest)) = text.split_once("\r\n\r\n") {
                        let length = head
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        if rest.len() >= length {
                            record.lock().expect("lock").push(rest.to_string());
                            request_head = head.to_string();
                            break;
                        }
                    }
                }
                let (status, content_type, body) = answer(&request_head);
                let response = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        (format!("http://{addr}/v2/auth/token"), seen)
    }

    async fn local_zendesk_refresh(
        status: u16,
        body: &'static str,
    ) -> (
        anyhow::Result<(String, i64, Option<String>)>,
        std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    ) {
        let (url, seen) = stub_endpoint(status, body).await;
        let config = RefreshConfig {
            endpoint: TokenEndpoint::Fixed {
                url: Box::leak(url.into_boxed_str()),
                alternates: &[],
            },
            ..ZENDESK_REFRESH
        };
        (
            refresh_access_token(
                &config,
                "old-refresh",
                Some("client"),
                Some("secret"),
                &serde_json::json!({}),
                None,
            )
            .await,
            seen,
        )
    }

    #[tokio::test]
    async fn zendesk_refresh_requests_expiry_and_returns_rotated_tokens() {
        for body in [
            r#"{"access_token":"new-access","refresh_token":"new-refresh"}"#,
            r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":1800}"#,
            r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":9223372036854775807,"token_type":"bEaReR"}"#,
        ] {
            let before = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs() as i64;
            let (result, seen) = local_zendesk_refresh(200, body).await;
            let (access, expires, refresh) = result.expect("valid rotating response");
            assert_eq!(access, "new-access");
            assert_eq!(refresh.as_deref(), Some("new-refresh"));
            assert!((before + 1800..=before + 1805).contains(&expires));
            let payload: serde_json::Value =
                serde_json::from_str(&seen.lock().unwrap()[0]).unwrap();
            assert_eq!(
                payload,
                serde_json::json!({"client_id":"client", "client_secret":"secret", "grant_type":"refresh_token", "refresh_token":"old-refresh", "expires_in":1800, "refresh_token_expires_in":2592000})
            );
        }
    }

    #[tokio::test]
    async fn zendesk_refresh_rejects_malformed_or_unrotated_tokens() {
        for (status, body) in [
            (
                401,
                r#"{"access_token":"secret-access","refresh_token":"secret-refresh"}"#,
            ),
            (200, r#"{"access_token":"","refresh_token":"new-refresh"}"#),
            (200, r#"{"access_token":"new-access"}"#),
            (200, r#"{"access_token":"new-access","refresh_token":""}"#),
            (
                200,
                r#"{"access_token":"new-access","refresh_token":"old-refresh"}"#,
            ),
            (
                200,
                r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":0}"#,
            ),
            (
                200,
                r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":-1}"#,
            ),
            (
                200,
                r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":1.5}"#,
            ),
            (
                200,
                r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":"1800"}"#,
            ),
            (
                200,
                r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":null}"#,
            ),
            (
                200,
                r#"{"access_token":"new-access","refresh_token":"new-refresh","token_type":"Basic"}"#,
            ),
            (
                200,
                r#"{"access_token":" new-access","refresh_token":"new-refresh"}"#,
            ),
            (
                200,
                r#"{"access_token":"new-access","refresh_token":"new-refresh "}"#,
            ),
            (
                200,
                r#"{"access_token":"new-access","refresh_token":"new-refresh","token_type":null}"#,
            ),
            (
                200,
                r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":18446744073709551615}"#,
            ),
            (200, "not json"),
        ] {
            let error = local_zendesk_refresh(status, body)
                .await
                .0
                .expect_err(body)
                .to_string();
            assert!(!error.contains("secret-access") && !error.contains("secret-refresh"));
        }
    }

    #[tokio::test]
    async fn zendesk_refresh_revocation_is_classified_without_echoing_provider_text() {
        for (status, body, revoked) in [
            (
                400,
                r#"{"error":"invalid_grant","error_description":"secret-refresh revoked"}"#,
                true,
            ),
            (401, r#"{"error":"invalid_grant"}"#, true),
            (500, r#"{"error":"invalid_grant"}"#, false),
            (
                400,
                r#"{"error":"invalid_grant","error_description":"not in a reasonable timeframe secret-refresh"}"#,
                false,
            ),
            (
                400,
                r#"{"error":"invalid_client","error_description":"secret-client"}"#,
                false,
            ),
            (
                400,
                r#"{"error":"secret-error-code","error_description":"secret-refresh"}"#,
                false,
            ),
        ] {
            let error = local_zendesk_refresh(status, body).await.0.expect_err(body);
            assert_eq!(error.is::<CredentialRevoked>(), revoked, "{status}: {body}");
            assert!(!format!("{error:#}").contains("secret"));
        }
    }

    /// A custom OAuth app refreshes with the standard form body and keeps the
    /// rotated refresh token (Box's are single-use), and a refused refresh
    /// token asks for a reconnect without echoing the provider's text.
    #[tokio::test]
    async fn custom_oauth_refresh_rotates_and_classifies_refusals() {
        async fn refresh(
            status: u16,
            body: &'static str,
        ) -> (
            anyhow::Result<(String, i64, Option<String>)>,
            std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        ) {
            let (url, seen) = stub_endpoint(status, body).await;
            let config = RefreshConfig {
                endpoint: TokenEndpoint::Fixed {
                    url: Box::leak(url.into_boxed_str()),
                    alternates: &[],
                },
                ..CUSTOM_OAUTH_REFRESH
            };
            let creds = serde_json::json!({});
            let result = refresh_access_token(
                &config,
                "old-refresh",
                Some("client"),
                Some("secret"),
                &creds,
                None,
            )
            .await;
            (result, seen)
        }

        let before = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let (result, seen) = refresh(
            200,
            r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":3600,"token_type":"bearer"}"#,
        )
        .await;
        let (access, expires, rotated) = result.expect("refreshed");
        assert_eq!(access, "new-access");
        assert_eq!(rotated.as_deref(), Some("new-refresh"));
        assert!((before + 3600..=before + 3605).contains(&expires));
        let sent: std::collections::HashMap<String, String> = form_pairs(&seen.lock().unwrap()[0]);
        assert_eq!(
            sent,
            [
                ("client_id", "client"),
                ("client_secret", "secret"),
                ("grant_type", "refresh_token"),
                ("refresh_token", "old-refresh"),
            ]
            .into_iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
        );

        let (result, _) = refresh(
            400,
            r#"{"error":"invalid_grant","error_description":"secret-refresh expired"}"#,
        )
        .await;
        let error = result.expect_err("refused");
        assert!(error.is::<CredentialRevoked>());
        assert!(!format!("{error:#}").contains("secret"));

        // A lifetime sent as a numeric string counts, as it does at sign-in.
        let (result, _) = refresh(200, r#"{"access_token":"new-access","expires_in":"300"}"#).await;
        let (_, expires, _) = result.expect("refreshed");
        assert!((before + 300..=before + 310).contains(&expires));

        // A code no standard defines is the provider's own text: never shown.
        let (result, _) = refresh(400, r#"{"error":"see https://evil.example/phish"}"#).await;
        let error = format!("{:#}", result.expect_err("refused"));
        assert!(!error.contains("evil"), "{error}");
        assert!(error.contains("a non-standard error code"), "{error}");
    }

    /// A connection's own token endpoint never has its redirect followed: the
    /// 302 is the answer, and where it points is never asked.
    #[tokio::test]
    async fn a_per_connection_token_client_never_follows_a_redirect() {
        let (url, seen) = stub_endpoint_answering(|_| {
            // The stub writes the content type as sent: a second header rides along.
            (302, "application/json\r\nlocation: /elsewhere", "{}")
        })
        .await;
        let response = token_client(true, None)
            .expect("client")
            .post(&url)
            .send()
            .await
            .expect("answered");
        assert_eq!(response.status(), reqwest::StatusCode::FOUND);
        assert_eq!(
            seen.lock().unwrap().len(),
            1,
            "the redirect was not followed"
        );
        let config = refresh_config(CUSTOM_OAUTH_PROVIDER).expect("custom OAuth refreshes");
        assert!(config.endpoint.per_connection());
    }

    /// The resolver a caller passes answers every lookup, and the refresh
    /// dials the address it returned: the gateway's egress guard, which
    /// refuses private addresses, is the only one asked.
    #[tokio::test]
    async fn refresh_dials_the_address_its_resolver_returns() {
        type Names = std::sync::Arc<std::sync::Mutex<Vec<String>>>;
        struct PinnedTo(std::net::SocketAddr, Names);
        impl reqwest::dns::Resolve for PinnedTo {
            fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
                self.1.lock().unwrap().push(name.as_str().to_string());
                let addr = self.0;
                Box::pin(async move { Ok(Box::new(std::iter::once(addr)) as reqwest::dns::Addrs) })
            }
        }
        let (url, _) = stub_endpoint(200, r#"{"access_token":"pinned"}"#).await;
        let stub = reqwest::Url::parse(&url).expect("stub url");
        let addr = std::net::SocketAddr::new(
            stub.host_str().expect("host").parse().expect("ip"),
            stub.port().expect("port"),
        );
        let config = RefreshConfig {
            endpoint: TokenEndpoint::Fixed {
                url: Box::leak(
                    format!("http://token.invalid:{}/token", addr.port()).into_boxed_str(),
                ),
                alternates: &[],
            },
            ..CUSTOM_OAUTH_REFRESH
        };
        let names = Names::default();
        let (access, _, _) = refresh_access_token(
            &config,
            "old-refresh",
            Some("client"),
            Some("secret"),
            &serde_json::json!({}),
            Some(std::sync::Arc::new(PinnedTo(
                addr,
                std::sync::Arc::clone(&names),
            ))),
        )
        .await
        .expect("refreshed through the resolver");
        assert_eq!(access, "pinned");
        assert_eq!(*names.lock().unwrap(), ["token.invalid"]);
    }

    /// `a=1&b=2` as a map, for asserting a form body without its order.
    fn form_pairs(body: &str) -> std::collections::HashMap<String, String> {
        reqwest::Url::parse(&format!("http://x/?{body}"))
            .expect("form body")
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect()
    }

    #[test]
    fn custom_oauth_refreshes_only_at_a_valid_declared_token_url() {
        let config = refresh_config(CUSTOM_OAUTH_PROVIDER).expect("custom OAuth refreshes");
        assert!(
            config.endpoint.per_connection(),
            "no redirects, quiet errors"
        );
        let endpoint = |url: serde_json::Value| {
            config.endpoint_for_connection(&serde_json::json!({ "token_url": url }))
        };
        assert_eq!(
            endpoint("https://api.box.com/oauth2/token".into()).as_deref(),
            Some("https://api.box.com/oauth2/token")
        );
        assert_eq!(
            endpoint("https://auth.example.com/token?tenant=a".into()).as_deref(),
            Some("https://auth.example.com/token?tenant=a")
        );
        for bad in [
            serde_json::json!(null),
            serde_json::json!(7),
            serde_json::json!(""),
            serde_json::json!("api.box.com/oauth2/token"),
            serde_json::json!("http://api.box.com/oauth2/token"),
            serde_json::json!("https://user:pw@api.example.com/oauth2/token"),
            serde_json::json!("https://api.box.com:8443/oauth2/token"),
            serde_json::json!("https://api.box.com/oauth2/token#x"),
            serde_json::json!("https://localhost/token"),
            serde_json::json!("https://127.0.0.1/token"),
            serde_json::json!("https://[::1]/token"),
            serde_json::json!("https://metadata/token"),
        ] {
            assert_eq!(endpoint(bad.clone()), None, "{bad}");
        }
        assert_eq!(config.endpoint_for_connection(&serde_json::json!({})), None);
    }

    #[test]
    fn custom_oauth_injects_bearer_only_through_its_declared_hosts() {
        let stored = serde_json::json!({ "api_hosts": ["api.box.com", "upload.box.com"] });
        assert!(declares_hosts(CUSTOM_OAUTH_PROVIDER));
        assert!(!declares_hosts("zendesk"));
        assert!(declares_host(
            CUSTOM_OAUTH_PROVIDER,
            Some(&stored),
            "api.box.com"
        ));
        assert!(declares_host(
            CUSTOM_OAUTH_PROVIDER,
            Some(&stored),
            "Upload.Box.com:443"
        ));
        for host in [
            "box.com",
            "evil.api.box.com",
            "api.box.com.evil.com",
            "account.box.com",
        ] {
            assert!(
                !declares_host(CUSTOM_OAUTH_PROVIDER, Some(&stored), host),
                "{host}"
            );
        }
        // Another provider never borrows the declaration.
        assert!(!declares_host("zendesk", Some(&stored), "api.box.com"));
        // Missing or malformed declarations declare nothing.
        for bad in [
            serde_json::json!({}),
            serde_json::json!({ "api_hosts": "api.box.com" }),
            serde_json::json!({ "api_hosts": ["https://api.box.com"] }),
            serde_json::json!({ "api_hosts": ["localhost"] }),
            serde_json::json!({ "api_hosts": ["10.0.0.1"] }),
            serde_json::json!({ "api_hosts": [null, 7] }),
        ] {
            let host = bad["api_hosts"]
                .as_array()
                .and_then(|a| a.first())
                .and_then(|v| v.as_str())
                .map_or("api.box.com", |h| h.trim_start_matches("https://"));
            assert!(
                !declares_host(CUSTOM_OAUTH_PROVIDER, Some(&bad), host),
                "{bad}"
            );
        }
        assert!(!declares_host(CUSTOM_OAUTH_PROVIDER, None, "api.box.com"));

        // Statically the provider matches no host, so it never claims one
        // from the built-in apps (guidance, policy, finalizers).
        assert!(!providers_for_host("api.box.com").contains(&CUSTOM_OAUTH_PROVIDER));
        assert!(!provider_matches_host_and_path(
            CUSTOM_OAUTH_PROVIDER,
            "api.box.com",
            "/2.0/files"
        ));
        assert!(credential_host_field(CUSTOM_OAUTH_PROVIDER, "api.box.com").is_none());
        assert!(needs_access_token(CUSTOM_OAUTH_PROVIDER));
        assert!(!injection_surface_samples()
            .iter()
            .any(|(provider, _, _)| *provider == CUSTOM_OAUTH_PROVIDER));

        let rules = build_app_injection_rules(CUSTOM_OAUTH_PROVIDER, "api.box.com", "tok");
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].0, "*");
        assert!(matches!(
            rules[0].1.as_slice(),
            [Injection::SetHeader { name, value }]
                if name == "authorization" && *value == "Bearer tok"
        ));
    }

    #[tokio::test]
    async fn legacy_refresh_keeps_optional_rotation_and_default_lifetime() {
        let (url, seen) = stub_endpoint(200, r#"{"access_token":"legacy-access"}"#).await;
        let config = RefreshConfig {
            endpoint: TokenEndpoint::Fixed {
                url: Box::leak(url.into_boxed_str()),
                alternates: &[],
            },
            ..GOOGLE_REFRESH
        };
        let before = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let (access, expires, rotated) = refresh_access_token(
            &config,
            "old",
            Some("client"),
            Some("secret"),
            &serde_json::json!({}),
            None,
        )
        .await
        .unwrap();
        assert_eq!(access, "legacy-access");
        assert_eq!(rotated, None);
        assert!((before + 3600..=before + 3605).contains(&expires));
        let body = &seen.lock().unwrap()[0];
        assert!(body.contains("grant_type=refresh_token"));
        assert!(!body.contains("expires_in"));
    }

    /// Docker Hub's "Create access token": the username and the stored
    /// personal access token go as `identifier` / `secret`, and the minted
    /// JWT comes back as `access_token`, its own `exp` (less a minute) the
    /// expiry.
    #[tokio::test]
    async fn docker_hub_mints_with_the_access_token_endpoint() {
        // A JWT whose payload is {"exp":4102444800}.
        let jwt = test_jwt(r#"{"exp":4102444800}"#);
        let body: &'static str = format!(r#"{{"access_token":"{jwt}"}}"#).leak();
        let (url, seen) = stub_endpoint(200, body).await;

        let (token, expires_at) = refresh_docker_hub_token(&url, "octo", "dckr_pat_x")
            .await
            .expect("minted");

        assert_eq!(token, jwt);
        assert_eq!(expires_at, 4_102_444_800 - 60);
        let sent: serde_json::Value =
            serde_json::from_str(&seen.lock().expect("lock")[0]).expect("json body");
        assert_eq!(
            sent,
            serde_json::json!({ "identifier": "octo", "secret": "dckr_pat_x" })
        );
    }

    /// Its one documented refusal, a 401, is a revoked token; a rate limit or
    /// an outage is not.
    #[tokio::test]
    async fn docker_hub_refuses_for_good_only_with_a_401() {
        for (status, revoked) in [(401, true), (429, false), (503, false)] {
            let (url, _) =
                stub_endpoint(status, r#"{"errinfo":null,"message":"unauthorized"}"#).await;
            let err = refresh_docker_hub_token(&url, "octo", "dckr_pat_x")
                .await
                .expect_err("refused");
            assert_eq!(is_revoked(&err), revoked, "{status}: {err}");
        }
    }

    /// A non-JSON answer (a proxy's HTML page, an empty 401) is classified
    /// by its status alone, never treated as a parse failure.
    #[tokio::test]
    async fn a_client_credentials_401_without_a_body_is_a_dead_secret() {
        let (url, _) = stub_endpoint(401, "").await;
        let err = refresh_via_client_credentials(&url, "id", "rotated")
            .await
            .expect_err("refused");
        assert!(is_revoked(&err), "{err}");

        let (url, _) = stub_endpoint(502, "<html>Bad Gateway</html>").await;
        let err = refresh_via_client_credentials(&url, "id", "secret")
            .await
            .expect_err("refused");
        assert!(!is_revoked(&err), "{err}");
    }
}
