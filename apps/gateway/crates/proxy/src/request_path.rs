//! Every request's path, settled where it enters the gateway.
//!
//! [`settle`] rewrites the request once, so everything after it (rules, keys,
//! limits, approvals, the activity feed, the upstream call) reads the one
//! spelling the service gets (`inject::settled_path`). [`refuse`] stops the
//! one kind of path that has no such spelling.

use std::borrow::Cow;

use hyper::http::uri::PathAndQuery;
use hyper::{Method, Request, Response, Uri};
use tracing::warn;

use super::hooks::{self, ForwardResponseBody};
use super::response;
use context::ProxyContext;
use inject::settled_path;

/// The activity-feed rule name a refusal is recorded under.
const RULE_NAME: &str = "Unclear path";

/// Rewrite the request's path to its settled spelling
/// ([`settled`](settled_path::settled)).
pub fn settle<B>(req: &mut Request<B>) {
    let Some(path_and_query) = req.uri().path_and_query() else {
        return;
    };
    let Cow::Owned(path) = settled_path::settled(path_and_query.as_str()) else {
        return;
    };
    let mut parts = req.uri().clone().into_parts();
    parts.path_and_query = PathAndQuery::try_from(path).ok();
    if let Ok(uri) = Uri::from_parts(parts) {
        *req.uri_mut() = uri;
    }
}

/// Refuse (403 `unclear_path_refused`, recorded as a block) a path that hides
/// a dot segment; `None` lets it through. Shared by the HTTP forward path and
/// the WebSocket upgrade.
pub fn refuse(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &Method,
    path: &str,
) -> Option<Response<ForwardResponseBody>> {
    if !settled_path::hides_dot_segment(path) {
        return None;
    }
    // The query can carry anything (tokens included), so only the path is
    // logged.
    let path_only = path.split('?').next().unwrap_or(path);
    warn!(%method, %host, path = %path_only, "BLOCKED: the path hides a dot segment");
    hooks::emit_block_telemetry(proxy_ctx, host, method.as_str(), path, RULE_NAME);
    Some(response::unclear_path_refused(method.as_str(), path_only))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_request_is_rewritten_in_place() {
        for (uri, want) in [
            ("/x/../v1/a?b=c", "/v1/a?b=c"),
            ("http://h.example:81/x/%2e%2e/v1", "http://h.example:81/v1"),
            ("/v1/a", "/v1/a"),
        ] {
            let mut req = Request::builder().uri(uri).body(()).unwrap();
            settle(&mut req);
            assert_eq!(req.uri().to_string(), want);
        }
    }
}
