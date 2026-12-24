//! What a session of an unclaimed account may send.
//!
//! An agent can make an account by itself. Until a person claims it, its
//! organization carries `unclaimed_until` and nobody answers for what it
//! sends. So its sessions send only calls that carry a credential of their
//! own, which in practice is the Test key's host. A call the gateway would
//! add nothing to is answered here and never sent: otherwise the account
//! would be a free anonymous relay on the gateway's addresses. The calls it
//! does send are counted, under a small hourly cap.
//!
//! One function decides it for every way a call leaves: a request inside TLS
//! and a plain HTTP one (`forward`), a WebSocket upgrade (`websocket`), the
//! open lane's CONNECT (`tunnel`) and the address form (`server`). A session
//! of an ordinary organization is let through on its first line.

use hyper::{Response, StatusCode};
use tracing::warn;

use cache::CacheStore;
use context::ProxyContext;
use telemetry::core::RequestDecision;

use super::hooks::{self, ForwardResponseBody};
use super::response;

/// How many calls an unclaimed organization sends in an hour. An agent
/// proving its set-up and rehearsing its own code stays far under it, and
/// it is too few to make the Test key's host worth reaching through us.
pub const CALLS_PER_HOUR: u64 = 120;
const WINDOW_SECS: u64 = 3600;

/// The activity-feed rule name a `claim_required` refusal is recorded under.
const CLAIM_RULE_NAME: &str = "Account not claimed";
/// The rule name the hourly cap is recorded and counted under.
const CAP_RULE_NAME: &str = "Unclaimed account call limit";
/// Where the count is kept: with the rate counters of the organization's
/// rules (`policy::count_in_window`), in the place of a vault and of a
/// rule. No vault and no rule has an id that reads this way, and the count
/// is the organization's, whichever vault and session sent the call.
const CAP_SCOPE: &str = "*";
const CAP_RULE_ID: &str = "unclaimed-calls";
/// What a call that could not be counted is told to wait.
const UNCOUNTED_RETRY_SECS: u64 = 60;

/// Refuse a call of an unclaimed account's session: 403 `claim_required`
/// when it would carry no credential of the session's (`injection_count`
/// is what was added to this request), 429 `unclaimed_rate_limited` when
/// the organization has sent all it may this hour. `None` lets it through,
/// counted. Called once the request's credentials are added, before it is
/// held for an approval, metered or sent.
///
/// A call that cannot be counted is refused as one past the cap. A person's
/// own rate limit lets such a call through, but nobody answers for this
/// account, so the cap is never off: not while the store is down.
pub async fn refuse(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    injection_count: usize,
    cache: &dyn CacheStore,
) -> Option<Response<ForwardResponseBody>> {
    let unclaimed_until_ms = proxy_ctx.unclaimed_until_ms?;
    let hostname = common::util::strip_port(host);

    if injection_count == 0 {
        warn!(%method, host = %hostname, "BLOCKED: an unclaimed account sends only calls that carry its own credential");
        hooks::emit_block_telemetry(proxy_ctx, host, method, path, CLAIM_RULE_NAME);
        return Some(response::claim_required(hostname, path, unclaimed_until_ms));
    }

    // The mark is read from the organization's own row, so its id is here.
    // A session with none is counted nowhere, and is refused with the rest.
    let counted = match proxy_ctx.organization_id.as_deref() {
        Some(organization_id) => {
            policy::count_in_window(organization_id, CAP_SCOPE, CAP_RULE_ID, WINDOW_SECS, cache)
                .await
        }
        None => None,
    };
    let retry_after_secs = match counted {
        Some(counted) if counted.count <= CALLS_PER_HOUR => return None,
        Some(counted) => {
            warn!(%method, host = %hostname, limit = CALLS_PER_HOUR, "RATE LIMITED: an unclaimed account's hourly calls are spent");
            counted.window_ends_in_secs
        }
        None => {
            warn!(%method, host = %hostname, "RATE LIMITED: an unclaimed account's call could not be counted");
            UNCOUNTED_RETRY_SECS
        }
    };
    if let Some(mut meta) = hooks::request_meta(
        proxy_ctx,
        host,
        method,
        path,
        StatusCode::TOO_MANY_REQUESTS.as_u16(),
        0,
    ) {
        meta.decision = Some(RequestDecision::RateLimited {
            rule_name: CAP_RULE_NAME.to_string(),
        });
        telemetry::on_request(meta.into_event());
    }
    Some(response::unclaimed_rate_limited(
        hostname,
        path,
        CALLS_PER_HOUR,
        retry_after_secs,
    ))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    /// 22 Dec 2026, 10:00 UTC.
    const UNTIL_MS: i64 = 1_797_933_600_000;

    fn session(organization_id: &str, unclaimed_until_ms: Option<i64>) -> ProxyContext {
        ProxyContext {
            workspace_id: Some("vault".into()),
            organization_id: Some(organization_id.into()),
            session_id: Some("session".into()),
            session_name: None,
            session_token: "test-token".into(),
            unclaimed_until_ms,
        }
    }

    /// A store that cannot count, and knows how often it was asked to.
    #[derive(Default)]
    struct Down {
        asked: AtomicUsize,
    }

    #[async_trait::async_trait]
    impl CacheStore for Down {
        async fn get_raw(&self, _key: &str) -> Option<String> {
            unreachable!("a call is only counted")
        }
        async fn set_raw(&self, _key: &str, _value: &str, _ttl_secs: u64) {
            unreachable!("a call is only counted")
        }
        async fn del(&self, _key: &str) {
            unreachable!("a call is only counted")
        }
        async fn del_by_prefix(&self, _prefix: &str) {
            unreachable!("a call is only counted")
        }
        async fn del_by_parts(&self, _head: &str, _part: &str) {
            unreachable!("a call is only counted")
        }
        async fn incr(&self, _key: &str, _ttl_secs: u64) -> Option<u64> {
            self.asked.fetch_add(1, Ordering::SeqCst);
            None
        }
        async fn incrby(&self, _key: &str, _amount: u64, _ttl_secs: u64) -> Option<u64> {
            unreachable!("a call is only counted")
        }
    }

    /// The status, the decision header and the `Retry-After` of an answer.
    fn told(resp: &Response<ForwardResponseBody>) -> (StatusCode, &str, Option<&str>) {
        let header = |name: &str| resp.headers().get(name).and_then(|v| v.to_str().ok());
        (
            resp.status(),
            header(response::DECISION_HEADER).expect("a decision header"),
            header("retry-after"),
        )
    }

    #[tokio::test]
    async fn an_ordinary_session_is_let_through_and_never_counted() {
        let store = Down::default();
        let ordinary = session("org", None);
        for injection_count in [0, 1] {
            let refused = refuse(
                &ordinary,
                "example.com",
                "GET",
                "/",
                injection_count,
                &store,
            )
            .await;
            assert!(refused.is_none(), "{injection_count} added");
        }
        assert_eq!(store.asked.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_call_with_no_credential_is_refused_and_never_counted() {
        let store = Down::default();
        let unclaimed = session("org", Some(UNTIL_MS));
        for (host, method) in [
            ("example.com", "GET"),
            ("api.github.com:443", "POST"),
            ("example.com:443", "CONNECT"),
        ] {
            let resp = refuse(&unclaimed, host, method, "/", 0, &store)
                .await
                .expect("refused");
            assert_eq!(
                told(&resp),
                (StatusCode::FORBIDDEN, "claim_required", None),
                "{host}"
            );
        }
        assert_eq!(store.asked.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_call_with_a_credential_is_sent_up_to_the_cap_and_refused_past_it() {
        let cache = cache::in_memory();
        let unclaimed = session("org-capped", Some(UNTIL_MS));
        for sent in 1..=CALLS_PER_HOUR {
            let refused = refuse(&unclaimed, "httpbin.org", "GET", "/get", 1, &*cache).await;
            assert!(refused.is_none(), "call {sent} is within the cap");
        }

        let resp = refuse(&unclaimed, "httpbin.org", "GET", "/get", 1, &*cache)
            .await
            .expect("the call past the cap is refused");
        let (status, decision, retry_after) = told(&resp);
        assert_eq!(
            (status, decision),
            (StatusCode::TOO_MANY_REQUESTS, "throttled")
        );
        let wait: u64 = retry_after.expect("Retry-After").parse().expect("seconds");
        assert!((1..=WINDOW_SECS).contains(&wait), "{wait}");

        // The count is one organization's: another's is not spent, and a
        // call with no credential is told to claim, not to wait.
        let other = session("org-fresh", Some(UNTIL_MS));
        assert!(refuse(&other, "httpbin.org", "GET", "/get", 1, &*cache)
            .await
            .is_none());
        let bare = refuse(&unclaimed, "example.com", "GET", "/", 0, &*cache)
            .await
            .expect("refused");
        assert_eq!(told(&bare).1, "claim_required");
    }

    #[tokio::test]
    async fn a_call_that_cannot_be_counted_is_refused_as_one_past_the_cap() {
        let store = Down::default();
        let unclaimed = session("org", Some(UNTIL_MS));
        let resp = refuse(&unclaimed, "httpbin.org", "GET", "/get", 1, &store)
            .await
            .expect("a call nobody could count is not sent");
        assert_eq!(
            told(&resp),
            (StatusCode::TOO_MANY_REQUESTS, "throttled", Some("60"))
        );
        assert_eq!(store.asked.load(Ordering::SeqCst), 1);

        // A session whose organization is not known is counted nowhere:
        // refused too, and the store is not asked.
        let nameless = ProxyContext {
            organization_id: None,
            ..session("org", Some(UNTIL_MS))
        };
        let resp = refuse(&nameless, "httpbin.org", "GET", "/get", 1, &store)
            .await
            .expect("refused");
        assert_eq!(told(&resp).0, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(store.asked.load(Ordering::SeqCst), 1);
    }
}
