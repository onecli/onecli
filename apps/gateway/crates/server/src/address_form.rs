//! The address form: `https://<gateway>/<host>/<path>`, for a client that
//! cannot be pointed at a proxy.
//!
//! A request is in the address form when its `Host` is the gateway's
//! address host (`GATEWAY_ADDRESS_HOST`), or its path starts with `/r/` on
//! any host. The rest of the path is `<host>[:port]/<path>`, and the query
//! is kept. The upstream is always dialed over `https://`.
//!
//! The credential is `Authorization: Bearer oc_agent_…` only. The gateway
//! takes it off the request, and the request then goes the way a proxied
//! one does: the same token check, throttle, destination guard, policy,
//! approvals, injection and request log.
//!
//! On the way back, `Location` and `Link` are rewritten so a redirect or a
//! next page still goes through the gateway, and `Set-Cookie` is dropped: a
//! cookie for the gateway's name would be shared by every upstream behind it.

use hyper::header::{HeaderMap, HeaderName, HeaderValue};
use hyper::http::uri::Authority;

/// The host the gateway answers the address form on (cloud).
pub const HOST_SETTING: &str = "GATEWAY_ADDRESS_HOST";

/// The settings this process was started with. Unset (tests, a server
/// built without them): `/r/` only.
static SETTINGS: std::sync::OnceLock<Settings> = std::sync::OnceLock::new();

/// Set once at boot. A second call is ignored.
pub fn install(settings: Settings) {
    let _ = SETTINGS.set(settings);
}

/// The settings in force.
pub fn settings() -> &'static Settings {
    static DEFAULT: Settings = Settings { host: None };
    SETTINGS.get().unwrap_or(&DEFAULT)
}

/// The path prefix of the address form on any host.
const PREFIX: &str = "/r/";

/// How the gateway takes the address form.
#[derive(Debug, Clone, Default)]
pub struct Settings {
    /// `GATEWAY_ADDRESS_HOST`, lowercased, no port. `None`: only `/r/`.
    pub host: Option<String>,
}

impl Settings {
    /// Read the setting.
    pub fn from_value(host: Option<&str>) -> Self {
        let host = host
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .map(str::to_ascii_lowercase);
        Self { host }
    }

    /// Whether a request is in the address form, and the part of its path
    /// that names the upstream (`<host>[:port]/<path>[?query]`).
    pub fn target<'a>(
        &self,
        host_header: Option<&str>,
        path_and_query: &'a str,
    ) -> Option<Form<'a>> {
        if let Some(rest) = path_and_query.strip_prefix(PREFIX) {
            return Some(Form {
                rest,
                prefixed: true,
            });
        }
        let ours = self.host.as_deref()?;
        let host = host_header.map(|h| strip_port(h).to_ascii_lowercase())?;
        if host != ours {
            return None;
        }
        let rest = path_and_query.strip_prefix('/')?;
        Some(Form {
            rest,
            prefixed: false,
        })
    }
}

/// The address form of one request, before its host is checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Form<'a> {
    /// `<host>[:port]/<path>[?query]`.
    pub rest: &'a str,
    /// Whether it came by `/r/` (else by the address host).
    pub prefixed: bool,
}

/// The upstream a request names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Upstream {
    /// `host` or `host:port`, as the client wrote it (lowercased).
    pub authority: String,
    /// `/path?query`, at least `/`.
    pub path_and_query: String,
}

/// Why a request's upstream is refused before anything is dialed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BadHost {
    /// No host, or one that is not a plain `host[:port]`.
    Unparseable,
    /// The address form names the gateway's own address host.
    Itself,
}

impl Form<'_> {
    /// Split the upstream out of the path. The host must be a plain
    /// `host[:port]`: no user, no `%`, nothing a URL parser could read two
    /// ways.
    pub fn upstream(&self, settings: &Settings) -> Result<Upstream, BadHost> {
        let (authority, tail) = match self.rest.find(['/', '?']) {
            Some(i) => self.rest.split_at(i),
            None => (self.rest, ""),
        };
        let path_and_query = if tail.is_empty() {
            "/".to_string()
        } else if tail.starts_with('?') {
            format!("/{tail}")
        } else {
            tail.to_string()
        };
        let plain = !authority.is_empty()
            && authority.bytes().all(|b| {
                b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']')
            });
        if !plain {
            return Err(BadHost::Unparseable);
        }
        // A port, if any, is all digits: `Authority` reads `host:x` as a
        // host with no port, which would dial another port than written.
        let port_text = match authority.rsplit_once(':') {
            // `[v6]:port`
            Some((h, p)) if h.ends_with(']') => Some(p),
            // `host:port`. A colon left of the last one is a bare `[v6]`.
            Some((h, p)) if !h.contains(':') => Some(p),
            _ => None,
        };
        if port_text.is_some_and(|p| {
            !p.bytes().all(|b| b.is_ascii_digit()) || p.parse::<u16>().map_or(true, |n| n == 0)
        }) {
            return Err(BadHost::Unparseable);
        }
        let parsed: Authority = authority.parse().map_err(|_| BadHost::Unparseable)?;
        let target = common::proxy_target::parse(&parsed, 443).map_err(|_| BadHost::Unparseable)?;
        let host = target.host.to_ascii_lowercase();
        if host.starts_with('.') {
            return Err(BadHost::Unparseable);
        }
        if settings.host.as_deref() == Some(host.as_str()) {
            return Err(BadHost::Itself);
        }
        Ok(Upstream {
            authority: target.authority().to_ascii_lowercase(),
            path_and_query,
        })
    }
}

/// The token in `Authorization: Bearer <token>`, if the header is exactly
/// that.
pub fn bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(hyper::header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    (!token.is_empty()).then_some(token)
}

/// The request headers the client sent to reach the gateway, never to be
/// sent on: its credential and what a load balancer in front adds.
pub const REMOVED_REQUEST_HEADERS: &[&str] = &[
    "authorization",
    "x-forwarded-for",
    "x-forwarded-proto",
    "x-forwarded-port",
    "x-forwarded-host",
    "forwarded",
];

/// Rewrite an answer's headers for the address form: `Location` and `Link`
/// through the gateway, `Set-Cookie` dropped.
///
/// `base` is the address form's own start, `https://gw.example/` or
/// `https://host/r/`. `upstream` is the authority the request went to, for
/// a `Location` relative to it.
pub fn rewrite_response_headers(headers: &mut HeaderMap, base: &str, upstream: &str) {
    headers.remove(hyper::header::SET_COOKIE);
    if let Some(location) = headers
        .get(hyper::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| rewrite_url(v, base, upstream))
        .and_then(|v| HeaderValue::from_str(&v).ok())
    {
        headers.insert(hyper::header::LOCATION, location);
    } else if headers.contains_key(hyper::header::LOCATION) {
        // A Location the gateway cannot read is not passed on: following it
        // would leave the gateway.
        headers.remove(hyper::header::LOCATION);
    }
    let link = HeaderName::from_static("link");
    let links: Vec<HeaderValue> = headers
        .get_all(&link)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .filter_map(|v| rewrite_link(v, base, upstream))
        .filter_map(|v| HeaderValue::from_str(&v).ok())
        .collect();
    headers.remove(&link);
    for value in links {
        headers.append(&link, value);
    }
}

/// One URL in the address form, or `None` for one it cannot read. An
/// absolute `http(s)://host/…` becomes `<base><host>/…`. A path relative to
/// the upstream (`/next`) becomes `<base><upstream>/next`. A path with no
/// leading `/` is left as it is: it is relative to the current address,
/// which already goes through the gateway.
pub fn rewrite_url(url: &str, base: &str, upstream: &str) -> Option<String> {
    if url.bytes().any(|b| b.is_ascii_control()) {
        return None;
    }
    let lower = url.to_ascii_lowercase();
    let rest = if lower.starts_with("https://") {
        &url[8..]
    } else if lower.starts_with("http://") {
        &url[7..]
    } else if let Some(rest) = url.strip_prefix("//") {
        rest
    } else if url.starts_with('/') {
        return Some(format!("{base}{upstream}{url}"));
    } else {
        return Some(url.to_string());
    };
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(end);
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let tail = if tail.is_empty() || !tail.starts_with('/') {
        format!("/{tail}")
    } else {
        tail.to_string()
    };
    Some(format!("{base}{}{tail}", authority.to_ascii_lowercase()))
}

/// A `Link` header value with each `<url>` rewritten. `None` drops the
/// whole value: one link the gateway cannot read is not passed on.
fn rewrite_link(value: &str, base: &str, upstream: &str) -> Option<String> {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(open) = rest.find('<') {
        let close = rest[open..].find('>')? + open;
        out.push_str(&rest[..=open]);
        out.push_str(&rewrite_url(&rest[open + 1..close], base, upstream)?);
        out.push('>');
        rest = &rest[close + 1..];
    }
    out.push_str(rest);
    Some(out)
}

fn strip_port(host: &str) -> &str {
    if host.starts_with('[') {
        return host
            .split_once(']')
            .map_or(host, |(h, _)| &host[..=h.len()]);
    }
    host.rsplit_once(':').map_or(host, |(h, _)| h)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(host: Option<&str>) -> Settings {
        Settings::from_value(host)
    }

    #[test]
    fn the_path_names_the_upstream_and_keeps_the_query() {
        let s = settings(None);
        let form = s
            .target(Some("anything"), "/r/api.example.com/v1/x?a=1&b=2")
            .unwrap();
        assert!(form.prefixed);
        let up = form.upstream(&s).unwrap();
        assert_eq!(up.authority, "api.example.com");
        assert_eq!(up.path_and_query, "/v1/x?a=1&b=2");

        let up = s
            .target(None, "/r/API.example.com:8443")
            .unwrap()
            .upstream(&s)
            .unwrap();
        assert_eq!(up.authority, "api.example.com:8443");
        assert_eq!(up.path_and_query, "/");

        let up = s
            .target(None, "/r/api.example.com?q=1")
            .unwrap()
            .upstream(&s)
            .unwrap();
        assert_eq!(up.path_and_query, "/?q=1");
    }

    #[test]
    fn the_address_host_takes_the_whole_path() {
        let s = settings(Some("GW.example.com"));
        let form = s
            .target(Some("gw.example.com:443"), "/api.example.com/v1")
            .unwrap();
        assert!(!form.prefixed);
        assert_eq!(form.upstream(&s).unwrap().authority, "api.example.com");
        // Another host is not the address form unless it uses /r/.
        assert_eq!(
            s.target(Some("other.example.com"), "/api.example.com/v1"),
            None
        );
        // With no address host set, only /r/.
        assert_eq!(
            settings(None).target(Some("gw.example.com"), "/api.example.com"),
            None
        );
        // A plain gateway route is not it.
        assert_eq!(settings(None).target(Some("127.0.0.1"), "/healthz"), None);
    }

    #[test]
    fn a_host_that_is_not_plain_is_refused() {
        let s = settings(Some("gw.example.com"));
        for bad in [
            "/r/",
            "/r//v1",
            "/r/user@api.example.com/v1",
            "/r/user:pw@api.example.com/v1",
            "/r/api%2eexample.com/v1",
            "/r/api.example.com:notaport/v1",
            "/r/api.example.com:99999/v1",
            "/r/api example.com/v1",
            "/r/api.example.com\\@evil/v1",
            "/r/.",
            // Characters a URL authority allows but no DNS name holds.
            "/r/a$b.example.com/v1",
            "/r/a'b.example.com/v1",
            "/r/a!b.example.com/v1",
        ] {
            let got = s.target(None, bad).map(|f| f.upstream(&s));
            assert_eq!(got, Some(Err(BadHost::Unparseable)), "{bad}");
        }
        assert_eq!(
            s.target(None, "/r/gw.example.com/x").unwrap().upstream(&s),
            Err(BadHost::Itself)
        );
    }

    #[test]
    fn each_authority_shape_reads_its_port() {
        let s = settings(None);
        let up = |path: &str| s.target(None, path).unwrap().upstream(&s);
        assert_eq!(up("/r/[::1]:8443/x").unwrap().authority, "[::1]:8443");
        assert_eq!(up("/r/[::1]/x").unwrap().authority, "[::1]");
        assert_eq!(
            up("/r/host.example:8443/x").unwrap().authority,
            "host.example:8443"
        );
        assert_eq!(up("/r/host.example/x").unwrap().authority, "host.example");
        for bad in [
            "/r/[::1]:x/v",
            "/r/[::1]:0/v",
            "/r/host.example:+80/v",
            "/r/host.example:/v",
        ] {
            assert_eq!(up(bad), Err(BadHost::Unparseable), "{bad}");
        }
    }

    #[test]
    fn only_a_bearer_header_is_a_credential() {
        let mut h = HeaderMap::new();
        assert_eq!(bearer(&h), None);
        h.insert(
            "authorization",
            HeaderValue::from_static("Bearer oc_agent_a_b"),
        );
        assert_eq!(bearer(&h), Some("oc_agent_a_b"));
        h.insert(
            "authorization",
            HeaderValue::from_static("bearer   oc_agent_a_b "),
        );
        assert_eq!(bearer(&h), Some("oc_agent_a_b"));
        h.insert("authorization", HeaderValue::from_static("Basic eDp5"));
        assert_eq!(bearer(&h), None);
        h.insert("authorization", HeaderValue::from_static("Bearer "));
        assert_eq!(bearer(&h), None);
    }

    #[test]
    fn location_and_link_go_through_the_gateway_and_cookies_are_dropped() {
        let base = "https://gw.example.com/";
        let mut h = HeaderMap::new();
        h.insert(
            "location",
            HeaderValue::from_static("https://cdn.example.net/file?x=1"),
        );
        h.append("set-cookie", HeaderValue::from_static("a=1"));
        h.append("set-cookie", HeaderValue::from_static("b=2"));
        h.append(
            "link",
            HeaderValue::from_static(r#"<https://api.example.com/items?page=2>; rel="next", </items?page=9>; rel="last""#),
        );
        rewrite_response_headers(&mut h, base, "api.example.com");
        assert_eq!(
            h["location"],
            "https://gw.example.com/cdn.example.net/file?x=1"
        );
        assert!(h.get("set-cookie").is_none());
        assert_eq!(
            h["link"],
            r#"<https://gw.example.com/api.example.com/items?page=2>; rel="next", <https://gw.example.com/api.example.com/items?page=9>; rel="last""#
        );
    }

    #[test]
    fn a_location_relative_to_the_upstream_keeps_its_host() {
        let base = "http://127.0.0.1:10255/r/";
        assert_eq!(
            rewrite_url("/login?next=%2F", base, "api.example.com").as_deref(),
            Some("http://127.0.0.1:10255/r/api.example.com/login?next=%2F")
        );
        assert_eq!(
            rewrite_url("page2", base, "api.example.com").as_deref(),
            Some("page2")
        );
        assert_eq!(
            rewrite_url("//cdn.example.net/a", base, "x").as_deref(),
            Some("http://127.0.0.1:10255/r/cdn.example.net/a")
        );
        assert_eq!(
            rewrite_url("HTTPS://Cdn.Example.net", base, "x").as_deref(),
            Some("http://127.0.0.1:10255/r/cdn.example.net/")
        );
    }

    #[test]
    fn a_link_the_gateway_cannot_read_is_not_passed_on() {
        let mut h = HeaderMap::new();
        h.insert(
            "location",
            HeaderValue::from_static("https://user@evil.example/"),
        );
        h.insert("link", HeaderValue::from_static("<https://a.example/x"));
        rewrite_response_headers(&mut h, "https://gw/", "api");
        assert!(h.get("location").is_none());
        assert!(h.get("link").is_none());
    }
}
