//! The browser origins the gateway's own routes answer CORS for.
//!
//! The gateway's browser routes (`/me`, approvals, vault pairing, cache
//! invalidation) run with credentials on: a self-hosted browser sends its
//! session cookie. An `Access-Control-Allow-Origin` header lets a page on that
//! origin read the answer, so the header goes only to the origins the API
//! itself trusts, by the API's own rule (`buildTrustedOrigins` in
//! `packages/api/src/lib/public-origins.ts`): the dashboard origin and its
//! loopback twin, the `ONECLI_TRUSTED_ORIGINS` extras, and an `API_URL` on
//! another host with its twin. An origin that may sign in is exactly one that
//! may call the gateway.
//!
//! `SameSite=Lax` is no substitute: it is site-scoped, so a page on another
//! port of the same host, or on a sibling subdomain, still sends the cookie.
//!
//! A build that serves many organizations pins the dashboard origin alone, as
//! the API does. Both halves run `trusted-origins-vectors.json`, so the two
//! rules cannot drift apart. Every configured origin is matched in the
//! spelling a browser sends (`browser_origin`), as the API's are.

use std::sync::OnceLock;

/// The dashboard's port when nothing sets `ONECLI_APP_PORT`.
pub(crate) const DEFAULT_APP_PORT: u16 = 10254;

/// The settings the browser origins are read from, as data, so the rules
/// are testable without touching the process environment.
#[derive(Debug, Default, Clone)]
pub(crate) struct OriginSettings {
    /// `ONECLI_EXTERNAL_URL`, the canonical public URL.
    pub external_url: Option<String>,
    /// `APP_URL`, its legacy alias.
    pub app_url: Option<String>,
    /// `NEXT_PUBLIC_APP_URL`, the second alias.
    pub next_public_app_url: Option<String>,
    /// `API_URL`, the split-host override of the API origin.
    pub api_url: Option<String>,
    /// `NEXT_PUBLIC_API_URL`, its second spelling.
    pub next_public_api_url: Option<String>,
    /// `ONECLI_APP_PORT`, the dashboard's port when no URL is set.
    pub app_port: Option<String>,
    /// `ONECLI_TRUSTED_ORIGINS`, extra origins, comma-separated.
    pub trusted_origins: Option<String>,
}

impl OriginSettings {
    /// The settings as this process's environment has them.
    pub(crate) fn from_env() -> Self {
        let var = |name: &str| std::env::var(name).ok();
        Self {
            external_url: var("ONECLI_EXTERNAL_URL"),
            app_url: var("APP_URL"),
            next_public_app_url: var("NEXT_PUBLIC_APP_URL"),
            api_url: var("API_URL"),
            next_public_api_url: var("NEXT_PUBLIC_API_URL"),
            app_port: var("ONECLI_APP_PORT"),
            trusted_origins: var("ONECLI_TRUSTED_ORIGINS"),
        }
    }
}

/// The origins the gateway answers, and the `ONECLI_TRUSTED_ORIGINS` entries
/// it ignored for not being origins (for the startup log).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct BrowserOrigins {
    pub allowed: Vec<String>,
    pub ignored: Vec<String>,
}

/// The browser origins for `settings`. `pinned` answers the dashboard origin
/// alone. Every allowed entry is a plain `scheme://host[:port]`, so it is a
/// valid header value and never a wildcard.
#[must_use]
pub(crate) fn browser_origins(settings: &OriginSettings, pinned: bool) -> BrowserOrigins {
    let app = browser_origin(&crate::resolve_dashboard_url(settings).url);
    let mut origins = vec![app.clone()];
    let mut ignored = Vec::new();
    if !pinned {
        origins.extend(loopback_twin(&app));
        let extras = settings.trusted_origins.as_deref().unwrap_or_default();
        for entry in extras.split(',').map(str::trim).filter(|e| !e.is_empty()) {
            match normalize_origin(entry) {
                Some(origin) => origins.push(browser_origin(&origin)),
                None => ignored.push(entry.to_string()),
            }
        }
        // Only a configured API origin on another host joins: a derived one
        // shares the dashboard's host.
        if let Some(api) = configured_api_origin(settings).map(|api| browser_origin(&api)) {
            if origin_host(&api) != origin_host(&app) {
                let twin = loopback_twin(&api);
                origins.push(api);
                origins.extend(twin);
            }
        }
    }
    let mut allowed: Vec<String> = Vec::with_capacity(origins.len());
    for origin in origins {
        // The API keeps an alias as written and never matches a request to
        // one that is not already a plain origin, so dropping it here answers
        // the same, and keeps a wildcard or a stray character out of the
        // header.
        if normalize_origin(&origin).as_deref() == Some(origin.as_str())
            && !allowed.contains(&origin)
        {
            allowed.push(origin);
        }
    }
    BrowserOrigins { allowed, ignored }
}

static PINNED: OnceLock<bool> = OnceLock::new();

/// Install whether the gateway answers the dashboard origin alone. Called
/// once at startup by the composition root; a second call is a startup-order
/// bug and panics.
pub fn install_pinned_dashboard_origin(pinned: bool) {
    if PINNED.set(pinned).is_err() {
        panic!("pinned dashboard origin installed twice");
    }
}

/// The process-wide answer, read once from the environment. Nothing
/// installed fails closed: the dashboard origin alone.
pub fn resolved() -> &'static BrowserOrigins {
    static RESOLVED: OnceLock<BrowserOrigins> = OnceLock::new();
    RESOLVED.get_or_init(|| {
        browser_origins(
            &OriginSettings::from_env(),
            PINNED.get().copied().unwrap_or(true),
        )
    })
}

/// `ONECLI_APP_PORT`, or the default when unset or not a port (1-65535).
pub(crate) fn app_port(raw: Option<&str>) -> u16 {
    raw.map(str::trim)
        .filter(|v| (1..=5).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|v| v.parse::<u16>().ok())
        .filter(|port| *port != 0)
        .unwrap_or(DEFAULT_APP_PORT)
}

/// A configured origin as `scheme://host[:port]` with the scheme lowercased,
/// or `None` when it is not a plain http(s) origin. The API's
/// `normalizeOrigin`: a path, a query, credentials or a wildcard never pass.
pub(crate) fn normalize_origin(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let (scheme, host) = trimmed.split_once("://")?;
    let scheme = ["http", "https"]
        .into_iter()
        .find(|s| scheme.eq_ignore_ascii_case(s))?;
    is_plain_host(host).then(|| format!("{scheme}://{host}"))
}

/// A configured origin spelled the way a browser sends `Origin`: lowercase
/// host, no default port, a compressed IP literal. The set is matched
/// exactly, so `HTTPS://OneCLI.Acme.example:443` would otherwise never match
/// its own dashboard. The API's `browserOrigin`, by the same URL standard
/// (the `url` crate here, `new URL` there). Only a value [`normalize_origin`]
/// accepts is respelled; anything else, or a value the standard refuses (a
/// port past 65535, a name ending in a number), stays as written, so no
/// origin that was not configured joins the set.
fn browser_origin(origin: &str) -> String {
    normalize_origin(origin)
        .and_then(|normalized| url::Url::parse(&normalized).ok())
        .map_or_else(
            || origin.to_string(),
            |url| url.origin().ascii_serialization(),
        )
}

/// The API's `HOST_PATTERN`: a name of `[A-Za-z0-9._~-]` or a bracketed IPv6
/// literal, then an optional port of up to five digits.
fn is_plain_host(host: &str) -> bool {
    let (name_ok, port) = match host.strip_prefix('[') {
        Some(rest) => match rest.split_once(']') {
            Some((literal, port)) => (
                !literal.is_empty()
                    && literal
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.'),
                port,
            ),
            None => return false,
        },
        None => {
            let (name, port) = host.split_at(host.find(':').unwrap_or(host.len()));
            (
                !name.is_empty()
                    && name.bytes().all(|b| {
                        b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'-')
                    }),
                port,
            )
        }
    };
    name_ok && (port.is_empty() || port.strip_prefix(':').is_some_and(is_port_digits))
}

fn is_port_digits(digits: &str) -> bool {
    (1..=5).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
}

/// An origin split as the API's `parseOrigin` splits it: a lowercase http(s)
/// scheme, a host (brackets kept), an optional port. The host is a bracketed
/// literal or, failing that, everything up to a `:` or `/`, the two
/// alternatives of the API's pattern in its order.
struct ParsedOrigin<'a> {
    scheme: &'a str,
    host: &'a str,
    port: Option<&'a str>,
}

fn parse_origin(origin: &str) -> Option<ParsedOrigin<'_>> {
    let (scheme, rest) = origin.split_once("://")?;
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let bracketed = rest
        .starts_with('[')
        .then(|| rest.find(']'))
        .flatten()
        .filter(|end| *end > 1)
        .map(|end| end + 1);
    let plain = rest.find([':', '/']).unwrap_or(rest.len());
    bracketed.into_iter().chain([plain]).find_map(|host_end| {
        let (host, rest) = rest.split_at(host_end);
        let port = match rest {
            "" => None,
            _ => Some(rest.strip_prefix(':').filter(|d| is_port_digits(d))?),
        };
        (!host.is_empty()).then_some(ParsedOrigin { scheme, host, port })
    })
}

fn origin_host(origin: &str) -> Option<&str> {
    parse_origin(origin).map(|parsed| parsed.host)
}

/// The loopback twin of an origin (`localhost` and `127.0.0.1`), when it has
/// one: an operator typing one where the config says the other reaches the
/// same deployment.
fn loopback_twin(origin: &str) -> Option<String> {
    let parsed = parse_origin(origin)?;
    let twin = match parsed.host {
        "localhost" => "127.0.0.1",
        "127.0.0.1" => "localhost",
        _ => return None,
    };
    Some(match parsed.port {
        Some(port) => format!("{}://{twin}:{port}", parsed.scheme),
        None => format!("{}://{twin}", parsed.scheme),
    })
}

/// `API_URL` (or `NEXT_PUBLIC_API_URL`) as configured, trailing slashes
/// dropped, when one is set.
fn configured_api_origin(settings: &OriginSettings) -> Option<String> {
    [&settings.api_url, &settings.next_public_api_url]
        .into_iter()
        .flatten()
        .map(|value| value.trim())
        .find(|value| !value.is_empty())
        .map(|value| value.trim_end_matches('/').to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vectors() -> serde_json::Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../packages/api/src/lib/trusted-origins-vectors.json"
        );
        let raw = std::fs::read_to_string(path).expect("the shared vectors file");
        serde_json::from_str(&raw).expect("the vectors file is JSON")
    }

    fn strings(value: &serde_json::Value) -> Vec<String> {
        value
            .as_array()
            .expect("a list")
            .iter()
            .map(|v| v.as_str().expect("a string").to_string())
            .collect()
    }

    fn settings_of(env: &serde_json::Value) -> OriginSettings {
        let mut settings = OriginSettings::default();
        for (name, value) in env.as_object().expect("an env object") {
            let value = Some(value.as_str().expect("a string value").to_string());
            match name.as_str() {
                "ONECLI_EXTERNAL_URL" => settings.external_url = value,
                "APP_URL" => settings.app_url = value,
                "NEXT_PUBLIC_APP_URL" => settings.next_public_app_url = value,
                "API_URL" => settings.api_url = value,
                "NEXT_PUBLIC_API_URL" => settings.next_public_api_url = value,
                "ONECLI_APP_PORT" => settings.app_port = value,
                "ONECLI_TRUSTED_ORIGINS" => settings.trusted_origins = value,
                other => panic!("the vectors name a setting the gateway does not read: {other}"),
            }
        }
        settings
    }

    /// The API runs the same file through `trustedBrowserOrigin`: the gateway
    /// answers exactly the origins the API trusts, no more.
    #[test]
    fn the_shared_vectors_hold() {
        let vectors = vectors();
        let cases = vectors["cases"].as_array().expect("cases");
        assert!(cases.len() >= 10, "the vectors file lost its cases");
        for case in cases {
            let name = case["name"].as_str().expect("a name");
            let answer = browser_origins(&settings_of(&case["env"]), false);
            let mut allowed = answer.allowed.clone();
            let mut trusted = strings(&case["trusted"]);
            allowed.sort();
            trusted.sort();
            assert_eq!(allowed, trusted, "{name}");
            for refused in strings(&case["refused"]) {
                assert!(
                    !answer.allowed.contains(&refused),
                    "{name}: {refused} must be refused"
                );
            }
        }
    }

    fn extras_and_split_api() -> OriginSettings {
        OriginSettings {
            external_url: Some("https://app.acme.example".into()),
            api_url: Some("https://api.acme.example".into()),
            trusted_origins: Some("https://alt.acme.example".into()),
            ..Default::default()
        }
    }

    /// A build that serves many organizations answers its dashboard alone,
    /// whatever else the settings name, as the API does.
    #[test]
    fn a_pinned_build_answers_the_dashboard_alone() {
        let pinned = browser_origins(&extras_and_split_api(), true);
        assert_eq!(pinned.allowed, vec!["https://app.acme.example".to_string()]);
        let open = browser_origins(&extras_and_split_api(), false);
        assert_eq!(open.allowed.len(), 3, "{:?}", open.allowed);
    }

    #[test]
    fn a_pinned_loopback_dashboard_gets_no_twin() {
        let pinned = browser_origins(&OriginSettings::default(), true);
        assert_eq!(pinned.allowed, vec!["http://localhost:10254".to_string()]);
    }

    /// The API pins `browserAppOrigin()`: the same spelling.
    #[test]
    fn a_pinned_dashboard_is_answered_as_a_browser_spells_it() {
        let pinned = browser_origins(
            &OriginSettings {
                external_url: Some("HTTPS://App.Acme.example:443/".into()),
                ..Default::default()
            },
            true,
        );
        assert_eq!(pinned.allowed, vec!["https://app.acme.example".to_string()]);
    }

    #[test]
    fn entries_that_are_not_origins_are_reported_and_never_answered() {
        let answer = browser_origins(
            &OriginSettings {
                trusted_origins: Some(
                    "https://ok.example,https://ok.example/path,*,null,https://a.example\r\nX-Injected: 1"
                        .into(),
                ),
                ..Default::default()
            },
            false,
        );
        assert!(answer.allowed.contains(&"https://ok.example".to_string()));
        assert_eq!(
            answer.ignored,
            vec![
                "https://ok.example/path".to_string(),
                "*".to_string(),
                "null".to_string(),
                "https://a.example\r\nX-Injected: 1".to_string(),
            ]
        );
        // Each answer goes into a response header as is.
        for origin in &answer.allowed {
            assert!(
                hyper::header::HeaderValue::from_str(origin).is_ok(),
                "{origin}"
            );
        }
    }

    /// `AllowOrigin::list` panics on `*`, so a wildcard set as the dashboard
    /// itself never reaches the list either.
    #[test]
    fn a_wildcard_dashboard_is_never_answered() {
        for settings in [
            OriginSettings {
                external_url: Some("*".into()),
                ..Default::default()
            },
            OriginSettings {
                app_url: Some("*".into()),
                api_url: Some("*".into()),
                ..Default::default()
            },
        ] {
            assert_eq!(
                browser_origins(&settings, false).allowed,
                Vec::<String>::new()
            );
            assert_eq!(
                browser_origins(&settings, true).allowed,
                Vec::<String>::new()
            );
        }
    }

    #[test]
    fn normalize_origin_is_the_apis() {
        for (raw, want) in [
            (
                "HTTPS://onecli.acme.example/",
                Some("https://onecli.acme.example"),
            ),
            (
                "  http://192.0.2.10:10254  ",
                Some("http://192.0.2.10:10254"),
            ),
            ("http://[::1]:10254", Some("http://[::1]:10254")),
            ("http://onecli.lan:10254", Some("http://onecli.lan:10254")),
            ("https://onecli.acme.example/path", None),
            ("https://user:pw@onecli.acme.example", None),
            ("https://onecli.acme.example?x=1", None),
            ("https://onecli.acme.example:123456", None),
            ("https://onecli.acme.example:", None),
            ("http://[]", None),
            ("http://[::1", None),
            ("ftp://onecli.acme.example", None),
            ("javascript:alert(1)", None),
            ("//onecli.acme.example", None),
            ("onecli.acme.example", None),
            ("*", None),
            ("", None),
        ] {
            assert_eq!(normalize_origin(raw).as_deref(), want, "{raw:?}");
        }
    }

    /// The URL standard's answers, the ones the API's `new URL(..).origin`
    /// and a browser's `Origin` give for the same values.
    #[test]
    fn browser_origin_spells_an_origin_as_a_browser_sends_it() {
        for (raw, want) in [
            (
                "HTTPS://OneCLI.Acme.example:443/",
                "https://onecli.acme.example",
            ),
            ("http://Extra.Acme.example:80", "http://extra.acme.example"),
            (
                "https://onecli.acme.example:80",
                "https://onecli.acme.example:80",
            ),
            ("http://LOCALHOST:10254", "http://localhost:10254"),
            ("http://[0:0:0:0:0:0:0:1]:10254", "http://[::1]:10254"),
            (
                "http://[::FFFF:127.0.0.1]:10254",
                "http://[::ffff:7f00:1]:10254",
            ),
            ("http://127.1:10254", "http://127.0.0.1:10254"),
            ("http://0x7f.1:10254", "http://127.0.0.1:10254"),
            (
                "https://xn--nxasmq6b.example",
                "https://xn--nxasmq6b.example",
            ),
            (
                "http://onecli.acme.example:0",
                "http://onecli.acme.example:0",
            ),
            // Refused by the standard: kept as written.
            ("http://foo.123", "http://foo.123"),
            (
                "http://onecli.acme.example:99999",
                "http://onecli.acme.example:99999",
            ),
            // Not an origin: kept as written, never the opaque `null`.
            (
                "https://onecli.acme.example/app",
                "https://onecli.acme.example/app",
            ),
            ("data:text/html,hi", "data:text/html,hi"),
            ("*", "*"),
        ] {
            assert_eq!(browser_origin(raw), want, "{raw:?}");
        }
    }
}
