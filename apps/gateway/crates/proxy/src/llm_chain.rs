//! A request moving along its vault's chain of LLM keys.
//!
//! A request that names no key of a provider whose keys chain (Anthropic)
//! goes with the first key in the vault's order that is not resting, and the
//! keys after it ride along ([`inject::llm_choice`]). When the provider
//! refuses the key for a reason of the key's own (a subscription's used-up
//! window, a rate limit, a revoked key, an API key with no credit), the
//! request is sent again with the next key, before a byte of the answer
//! reaches the agent ([`crate::forward`]). The key that was refused rests,
//! so the next requests start past it until it wakes.
//!
//! What the provider says is read here ([`judge`]). Anthropic answers a
//! subscription with a 429 that carries no `anthropic-ratelimit-unified-*`
//! header when the request is not one the plan serves (anything but Claude
//! Code): that refusal is the request's, not the key's, so it moves the
//! request on and rests nothing. A 429 that rests a subscription says so
//! with `anthropic-ratelimit-unified-status: rejected`.
//!
//! The rests live in the shared cache ([`CacheStore`]): every gateway
//! instance of a cloud deployment sees them, and a self-hosted gateway keeps
//! them in its memory. A rest is a hint about the provider, never a
//! credential: losing one only costs a refused try. A refused sign-in keeps
//! a salted HMAC tag of the value that was refused ([`RefusedValue`]), which
//! tells a new value from it and gives nothing of it back.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use ring::rand::SecureRandom as _;

use anyhow::Context as _;
use futures_util::StreamExt as _;
use hyper::body::Bytes;
use hyper::{HeaderMap, StatusCode};
use serde::{Deserialize, Serialize};
use tracing::info;

use cache::{CacheStore, StoreUnavailable};
use inject::llm_choice::{LlmKey, Rests};
use inject::InjectionRule;

/// How much of a refusal's body is read to judge it. Anthropic's error
/// bodies are well under 1 KiB.
pub const BODY_LIMIT: usize = 8 * 1024;

/// The longest a request body may be for the request to move to another
/// key: it is kept whole in memory to be sent again. Anthropic takes up to
/// 32 MB; a request past this is sent once, as a stream, as any other.
pub const MAX_KEPT_BODY: usize = 16 * 1024 * 1024;

/// The most memory a request's declared length reserves before its bytes
/// arrive.
const FIRST_RESERVE: usize = 1024 * 1024;

/// The longest the gateway waits for a request's body to keep it. A body
/// still coming after this goes on as a stream, sent once, under the send's
/// own deadline: an agent that stops sending cannot hold the request here.
const KEEP_WITHIN: Duration = Duration::from_secs(30);

/// A subscription's window is used up, but Anthropic did not say when it
/// opens again.
const PLAN_REST_UNKNOWN: Duration = Duration::from_secs(5 * 60);
/// The longest a key rests: a weekly window, and a day of slack.
const MAX_REST: Duration = Duration::from_secs(8 * 24 * 60 * 60);
/// A rate limit's rest, when it says nothing of its own.
const RATE_LIMIT_REST: Duration = Duration::from_secs(60);
/// The longest a rate limit's own `retry-after` rests a key.
const MAX_RATE_LIMIT_REST: Duration = Duration::from_secs(10 * 60);
/// A key the provider no longer takes. Short: a person who fixes it should
/// not wait long, and a refresh may already have replaced it.
const REVOKED_REST: Duration = Duration::from_secs(5 * 60);
/// An API key with no credit left. Long enough not to try it on every
/// request, short enough to notice a top-up.
const NO_CREDIT_REST: Duration = Duration::from_secs(30 * 60);
/// How long a session starts past keys that refused one of its requests
/// for a reason of the request's own, when the key after them asks a
/// person ([`pass_over`]): long enough for the agent's retry to meet that
/// key's approval, short enough that the session soon goes back to them.
const PASS_OVER: Duration = Duration::from_secs(60);

/// What a provider's answer to one key means for the request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// The answer stands and goes to the agent: it succeeded, or failed in
    /// a way another key would not change (an overloaded provider, a bad
    /// request).
    Stands,
    /// The key could not serve this request: it moves to the next key.
    MovesOn(Refusal),
}

/// Why a key could not serve a request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// A refusal of the key's own: it rests for the time given.
    Rests(Duration, RestReason),
    /// A subscription refused this request without a window's word. The
    /// key is fine and rests nothing.
    RefusedForThisRequest,
    /// The key may not make this request. It rests nothing.
    NotPermitted,
}

impl Refusal {
    /// The word the logs give.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Rests(_, reason) => reason.as_str(),
            Self::RefusedForThisRequest => "refused_for_this_request",
            Self::NotPermitted => "not_permitted",
        }
    }
}

/// Why a key rests. Kept with its rest, so a person is told.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RestReason {
    /// A subscription's usage window is used up.
    PlanLimitReached,
    /// The provider rate limits the key.
    RateLimited,
    /// The provider refused the key itself (revoked, signed out).
    KeyRefused,
    /// The paid key is out of credit.
    NoCredit,
}

impl RestReason {
    /// The word the logs and the internal route give.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PlanLimitReached => "plan_limit_reached",
            Self::RateLimited => "rate_limited",
            Self::KeyRefused => "key_refused",
            Self::NoCredit => "no_credit",
        }
    }
}

/// Whether judging a `status` needs the answer's body.
fn reads_body(status: StatusCode) -> bool {
    matches!(status, StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN)
}

/// What `resp`, the answer to a request sent with `key`, means
/// ([`judge`]), and the answer whole again: a body read to judge it is
/// replayed in front of the rest.
pub async fn judge_answer(
    key: &LlmKey,
    resp: reqwest::Response,
    now: SystemTime,
) -> anyhow::Result<(Verdict, reqwest::Response)> {
    let status = resp.status();
    if !reads_body(status) {
        let verdict = judge(key, status, resp.headers(), None, now);
        return Ok((verdict, resp));
    }
    let version = resp.version();
    let headers = resp.headers().clone();
    let mut stream = Box::pin(resp.bytes_stream());
    let head = crate::body::read_head(&mut stream, BODY_LIMIT)
        .await
        .context("reading a refused LLM key's answer")?;
    let verdict = judge(
        key,
        status,
        &headers,
        head.complete.then_some(&head.bytes[..]),
        now,
    );
    let resp = crate::body::response_with_head(status, version, headers, head.bytes, stream);
    Ok((verdict, resp))
}

/// What the answer to a request sent with `key` means ([`Verdict`]). `body`
/// is the answer's whole body as read off the wire (gzipped when the agent
/// accepted gzip), when the status needs it. Only Anthropic's keys chain,
/// so only Anthropic's answers are read.
#[must_use]
pub fn judge(
    key: &LlmKey,
    status: StatusCode,
    headers: &HeaderMap,
    body: Option<&[u8]>,
    now: SystemTime,
) -> Verdict {
    if key.provider != "anthropic" {
        return Verdict::Stands;
    }
    // Read as Anthropic's error, never searched as text: a 400 can quote
    // the request back, so an agent could otherwise put the words in.
    let error = || {
        body.and_then(|body| crate::body::decoded(headers, body, BODY_LIMIT))
            .and_then(|text| serde_json::from_slice::<ErrorBody>(&text).ok())
            .map(|body| body.error)
    };
    match status {
        StatusCode::TOO_MANY_REQUESTS => {
            if header(headers, "anthropic-ratelimit-unified-status") == Some("rejected") {
                let rest = header(headers, "anthropic-ratelimit-unified-reset")
                    .and_then(|reset| reset.trim().parse::<u64>().ok())
                    .map(|reset| until(reset, now))
                    .unwrap_or(PLAN_REST_UNKNOWN);
                return resting(rest.min(MAX_REST), RestReason::PlanLimitReached);
            }
            match header(headers, "retry-after").and_then(|v| v.trim().parse::<u64>().ok()) {
                Some(secs) => resting(
                    Duration::from_secs(secs).clamp(Duration::from_secs(1), MAX_RATE_LIMIT_REST),
                    RestReason::RateLimited,
                ),
                // A subscription refused without a window's word: the plan
                // does not serve this request. The key is fine.
                None if key.subscription => Verdict::MovesOn(Refusal::RefusedForThisRequest),
                None => resting(RATE_LIMIT_REST, RestReason::RateLimited),
            }
        }
        StatusCode::UNAUTHORIZED => resting(REVOKED_REST, RestReason::KeyRefused),
        StatusCode::BAD_REQUEST if error().is_some_and(|error| error.says_no_credit()) => {
            resting(NO_CREDIT_REST, RestReason::NoCredit)
        }
        StatusCode::FORBIDDEN if error().is_some_and(|error| error.kind == "permission_error") => {
            Verdict::MovesOn(Refusal::NotPermitted)
        }
        _ => Verdict::Stands,
    }
}

fn resting(rest: Duration, reason: RestReason) -> Verdict {
    Verdict::MovesOn(Refusal::Rests(rest, reason))
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

/// The time from `now` to `epoch_secs`, at least a second.
fn until(epoch_secs: u64, now: SystemTime) -> Duration {
    UNIX_EPOCH
        .checked_add(Duration::from_secs(epoch_secs))
        .and_then(|at| at.duration_since(now).ok())
        .unwrap_or_default()
        .max(Duration::from_secs(1))
}

/// Anthropic's error answer: `{"type":"error","error":{"type":..,"message":..}}`.
#[derive(Deserialize)]
struct ErrorBody {
    error: AnthropicError,
}

#[derive(Deserialize)]
struct AnthropicError {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    message: String,
}

impl AnthropicError {
    /// The paid key has no credit left. Its message opens with the words,
    /// where a message that quotes the request opens with the field.
    fn says_no_credit(&self) -> bool {
        const NO_CREDIT: &str = "your credit balance is too low";
        self.kind == "invalid_request_error"
            && self
                .message
                .get(..NO_CREDIT.len())
                .is_some_and(|start| start.eq_ignore_ascii_case(NO_CREDIT))
    }
}

/// A key's rest, as the cache holds it.
#[derive(Debug, Serialize, Deserialize)]
struct Rest {
    /// When it wakes, milliseconds since the epoch.
    wakes_ms: u64,
    /// Why it rests. A record written before reasons were kept has none.
    #[serde(default)]
    reason: Option<RestReason>,
    /// The newest value it was written for ([`LlmKey::version`]): for a
    /// refused sign-in, the value that was refused.
    #[serde(default)]
    version: i32,
    /// For a refused sign-in, the values that were refused at `version`,
    /// the newest last ([`MAX_REFUSED`] at most). The version alone does not
    /// tell a new value of a key read from a secret manager: one changed
    /// there keeps its version here. Every one is kept, not only the last:
    /// a session whose cache still holds an older value is not sent with
    /// it again. Empty for every other reason, and for a record written
    /// before they were kept.
    #[serde(default)]
    refused: Vec<RefusedValue>,
}

impl Rest {
    /// Whether it still holds for the key's value at `version`, as `sent`
    /// would carry it (`None` when the value is not at hand). A refused
    /// sign-in is about the value that was sent: a new one (a person's, the
    /// sign-in's refresh, or a new one in the secret manager it is read
    /// from) is a fresh try, even when the refusal of the old one comes back
    /// later. A used-up plan, a rate limit or no credit are the account's,
    /// and outlast a new value of it.
    fn holds_for(&self, version: i32, sent: Option<&InjectionRule>) -> bool {
        self.reason != Some(RestReason::KeyRefused)
            || (self.version == version
                && match sent {
                    Some(sent) if !self.refused.is_empty() => {
                        self.refused.iter().any(|refused| refused.is(sent))
                    }
                    _ => true,
                })
    }
}

/// The most refused values one rest keeps: a value changed in its secret
/// manager more often than this within one rest is tried again once.
const MAX_REFUSED: usize = 4;

/// A value a provider refused, as a rest keeps it: an HMAC-SHA256 tag of
/// the value under a salt of its own as the key, never the value. The
/// values a chain holds are API keys and sign-in tokens, far too long to be
/// guessed back from it, and the salt keeps two rests of one value from
/// matching each other. The tag is kept whole, so a check of it is
/// `hmac::verify`, constant time, as every check of a secret is.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct RefusedValue {
    salt: String,
    tag: String,
}

/// Salt bytes.
const SALT_LEN: usize = 16;

impl RefusedValue {
    /// The value `sent` carries, under a new salt. `None` when no salt can
    /// be drawn: the rest then holds by version alone, as before.
    fn of(sent: &InjectionRule) -> Option<Self> {
        let mut salt = [0u8; SALT_LEN];
        ring::rand::SystemRandom::new().fill(&mut salt).ok()?;
        let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &salt);
        Some(Self {
            salt: hex::encode(salt),
            tag: hex::encode(ring::hmac::sign(&key, &carried_values(sent))),
        })
    }

    /// Whether `sent` carries the value that was refused, checked in
    /// constant time. A record that does not decode holds, as one without
    /// a value does.
    fn is(&self, sent: &InjectionRule) -> bool {
        match (hex::decode(&self.salt), hex::decode(&self.tag)) {
            (Ok(salt), Ok(tag)) => {
                let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &salt);
                ring::hmac::verify(&key, &carried_values(sent), &tag).is_ok()
            }
            _ => true,
        }
    }
}

/// What `sent` puts on a request: every value it carries, each with its
/// length before it, so no two lists of values read alike. Wiped when
/// dropped, as it holds the values.
fn carried_values(sent: &InjectionRule) -> zeroize::Zeroizing<Vec<u8>> {
    let mut out = zeroize::Zeroizing::new(Vec::new());
    for injection in &sent.injections {
        let value = match injection {
            inject::Injection::SetHeader { value, .. }
            | inject::Injection::SetParam { value, .. }
            | inject::Injection::SetPath { value, .. }
            | inject::Injection::ReplacePathRegex { value, .. } => value.expose(),
            inject::Injection::RemoveHeader { .. } | inject::Injection::AddHeaderItem { .. } => {
                continue
            }
        };
        out.extend_from_slice(&(value.len() as u64).to_le_bytes());
        out.extend_from_slice(value.as_bytes());
    }
    out
}

/// The cache key of a key's rest. Fenced by the organization, as every
/// cache key that names a service is.
fn rest_key(organization_id: &str, key_id: &str) -> String {
    format!("llm-rest:{organization_id}:{key_id}")
}

/// `at` in milliseconds since the epoch.
fn epoch_ms(at: SystemTime) -> u64 {
    at.duration_since(UNIX_EPOCH).map_or(0, |since| {
        u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
    })
}

/// The seconds from `now` until `wakes_ms`, one at least: how long the
/// store keeps a rest.
fn ttl_secs(wakes_ms: u64, now: SystemTime) -> u64 {
    wakes_ms
        .saturating_sub(epoch_ms(now))
        .div_ceil(1_000)
        .max(1)
}

/// Rest the key `sent` went with for `rest` from `now`: the requests that
/// follow start past it until it wakes, while its value is the one that was
/// sent ([`Rest::holds_for`]). A late answer for an older value never cuts a
/// newer value's running rest short: a refused sign-in of the old value is
/// that value's alone, and a limit of the account replaces the newer rest
/// only when it lasts longer. A refused sign-in at the same version (a key
/// read from a secret manager) adds its value to the running rest's. The
/// store has no compare-and-set, so two answers landing at the same moment
/// may still cross: the value one of them refused is then tried once more,
/// and rests again.
pub async fn rest(
    cache: &dyn CacheStore,
    organization_id: &str,
    sent: &InjectionRule,
    rest: Duration,
    reason: RestReason,
    now: SystemTime,
) {
    let Some(key) = sent.llm.as_ref() else {
        return;
    };
    let cache_key = rest_key(organization_id, &key.id);
    let wakes_ms = epoch_ms(now + rest);
    let held = cache
        .get::<Rest>(&cache_key)
        .await
        .filter(|held| held.wakes_ms > epoch_ms(now));
    let stands = held.as_ref().is_some_and(|held| {
        held.version > key.version
            && (reason == RestReason::KeyRefused || held.wakes_ms >= wakes_ms)
    });
    if stands {
        info!(key_id = %key.id, reason = reason.as_str(), "LLM key refused for an older value; its newer value's rest stands");
        return;
    }
    // A refused sign-in at the version of a running one adds its value to
    // it and keeps it running at least as long: both values were refused,
    // and a session may still hold either.
    let (wakes_ms, refused) = match (reason, held.as_ref()) {
        (RestReason::KeyRefused, Some(held))
            if held.reason == Some(RestReason::KeyRefused) && held.version == key.version =>
        {
            let mut refused: Vec<RefusedValue> = held
                .refused
                .iter()
                .filter(|value| !value.is(sent))
                .cloned()
                .collect();
            refused.extend(RefusedValue::of(sent));
            let over = refused.len().saturating_sub(MAX_REFUSED);
            refused.drain(..over);
            (wakes_ms.max(held.wakes_ms), refused)
        }
        (RestReason::KeyRefused, _) => (wakes_ms, RefusedValue::of(sent).into_iter().collect()),
        _ => (wakes_ms, Vec::new()),
    };
    info!(key_id = %key.id, provider = %key.provider, reason = reason.as_str(), rest_secs = rest.as_secs(), "LLM key rests");
    cache
        .set(
            &cache_key,
            &Rest {
                wakes_ms,
                reason: Some(reason),
                // The newest value it knows of: an older value's limit that
                // outlasts a newer rest keeps the newer version, so a later
                // answer for the older value still cannot cut it short.
                version: held.map_or(key.version, |held| held.version.max(key.version)),
                refused,
            },
            ttl_secs(wakes_ms, now),
        )
        .await;
}

/// A key's running rest, as [`rests_of`] reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyRest {
    pub key_id: String,
    /// When it wakes, milliseconds since the epoch.
    pub wakes_ms: u64,
    /// `None` for a record written before reasons were kept.
    pub reason: Option<RestReason>,
}

/// The rests still running at `now` of `keys` (an id with the version of
/// its value now) in one organization, in the order given. A key of another
/// organization reads nothing, and a refused sign-in reads nothing once the
/// value changed ([`Rest::holds_for`]). The reads run together. `Err` when
/// the store could not be read: no rest is known, which is not the same as
/// none.
pub async fn rests_of(
    cache: &dyn CacheStore,
    organization_id: &str,
    keys: &[(String, i32)],
    now: SystemTime,
) -> Result<Vec<KeyRest>, StoreUnavailable> {
    let now_ms = epoch_ms(now);
    let read =
        futures_util::future::join_all(keys.iter().map(|(id, _)| async move {
            cache.try_get::<Rest>(&rest_key(organization_id, id)).await
        }))
        .await;
    let mut rests = Vec::new();
    for ((key_id, version), rest) in keys.iter().zip(read) {
        if let Some(rest) =
            rest?.filter(|rest| rest.wakes_ms > now_ms && rest.holds_for(*version, None))
        {
            rests.push(KeyRest {
                key_id: key_id.clone(),
                wakes_ms: rest.wakes_ms,
                reason: rest.reason,
            });
        }
    }
    Ok(rests)
}

/// End `key_id`'s rest in one organization: the next request may go with
/// it again. A key that does not rest is left as it is. `Err` when the
/// store did not take it, and the rest may still run.
pub async fn wake(
    cache: &dyn CacheStore,
    organization_id: &str,
    key_id: &str,
) -> Result<(), StoreUnavailable> {
    cache.try_del(&rest_key(organization_id, key_id)).await?;
    info!(key_id, "LLM key woken");
    Ok(())
}

/// The keys one session starts past for a while ([`pass_over`]), as the
/// cache holds them.
#[derive(Debug, Serialize, Deserialize)]
struct Passed {
    key_ids: Vec<String>,
    /// When the session goes back to them, milliseconds since the epoch.
    wakes_ms: u64,
}

/// The cache key of the keys a session passes over. Fenced by the
/// organization.
fn passed_key(organization_id: &str, session_id: &str) -> String {
    format!("llm-pass:{organization_id}:{session_id}")
}

/// Start `session_id`'s next requests past `key_ids` for [`PASS_OVER`]: keys
/// that refused a request of this session for a reason of the request's own
/// (they rest nothing), when the key after them asks a person. The agent's
/// retry then goes with that key and is held for its approval, where it
/// would otherwise meet the same refusal again. Other sessions keep the
/// keys: nothing is wrong with them. The keys the session already passes
/// over are kept with them, so a retry that is refused in turn goes on down
/// the order instead of back to its start.
pub async fn pass_over(
    cache: &dyn CacheStore,
    organization_id: &str,
    session_id: &str,
    key_ids: Vec<String>,
    now: SystemTime,
) {
    let key = passed_key(organization_id, session_id);
    let mut passed = cache
        .get::<Passed>(&key)
        .await
        .filter(|passed| passed.wakes_ms > epoch_ms(now))
        .map(|passed| passed.key_ids)
        .unwrap_or_default();
    for id in key_ids {
        if !passed.contains(&id) {
            passed.push(id);
        }
    }
    info!(session_id, key_ids = ?passed, pass_secs = PASS_OVER.as_secs(), "LLM keys passed over for this session");
    cache
        .set(
            &key,
            &Passed {
                key_ids: passed,
                wakes_ms: epoch_ms(now + PASS_OVER),
            },
            PASS_OVER.as_secs(),
        )
        .await;
}

/// The chained keys among `rules` that rest now, and those `session_id`
/// passes over ([`pass_over`]). Read only when a provider has two or more
/// of them: a single key has nowhere to move, so it is sent whatever its
/// rest. The reads run together. A refused sign-in holds only for the
/// values it refused: a key that now carries another value at the same
/// version (one changed in its secret manager) is tried. The rest itself
/// stays: a session may still hold a refused value, and the rests a person
/// sees ([`rests_of`]) never read a value, so they show it until it ends.
pub async fn rests(
    cache: &dyn CacheStore,
    organization_id: &str,
    session_id: Option<&str>,
    rules: &[InjectionRule],
    now: SystemTime,
) -> Rests {
    let keys: Vec<(&InjectionRule, &LlmKey)> = rules
        .iter()
        .filter_map(|rule| rule.llm.as_ref().map(|key| (rule, key)))
        .filter(|(_, key)| key.chains() && !key.unavailable)
        .collect();
    let chained = keys.iter().any(|(_, key)| {
        keys.iter()
            .any(|(_, other)| other.provider == key.provider && other.id != key.id)
    });
    if !chained {
        return Rests::new();
    }
    let now_ms = epoch_ms(now);
    let rested = futures_util::future::join_all(keys.iter().map(|(_, key)| async move {
        cache.get::<Rest>(&rest_key(organization_id, &key.id)).await
    }));
    let passed = async {
        match session_id {
            Some(session_id) => {
                cache
                    .get::<Passed>(&passed_key(organization_id, session_id))
                    .await
            }
            None => None,
        }
    };
    let (rested, passed) = futures_util::join!(rested, passed);
    let mut rests: Rests = keys
        .iter()
        .zip(rested)
        .filter_map(|((rule, key), rest)| {
            rest.filter(|rest| rest.wakes_ms > now_ms && rest.holds_for(key.version, Some(rule)))
                .map(|rest| (key.id.clone(), rest.wakes_ms))
        })
        .collect();
    if let Some(passed) = passed.filter(|passed| passed.wakes_ms > now_ms) {
        for id in passed.key_ids {
            if keys.iter().any(|(_, key)| key.id == id) {
                let wakes = rests.entry(id).or_default();
                *wakes = (*wakes).max(passed.wakes_ms);
            }
        }
    }
    rests
}

/// What the session holds now for `next`, read again before a request
/// moves to it: while the request waited on its first key, a person may
/// have taken `next` out of the session, turned it off or changed its
/// permission (the API flushes the cache on each). Its rule, and the whole
/// answer it was read from: the rest of what the request carries and the
/// rules are checked against it too. `None` when the session is over or
/// paused, cannot be read, or no longer holds `next` readable for `path`.
pub async fn held_now(
    engine: &crate::connect::PolicyEngine,
    cache: &dyn CacheStore,
    proxy_ctx: &context::ProxyContext,
    policy_host: &str,
    next: &LlmKey,
    path: &str,
) -> Option<(InjectionRule, crate::connect::ConnectResponse)> {
    let (Some(organization_id), Some(workspace_id), Some(session_id)) = (
        proxy_ctx.organization_id.as_deref(),
        proxy_ctx.workspace_id.as_deref(),
        proxy_ctx.session_id.as_deref(),
    ) else {
        return None;
    };
    let now = crate::connect::resolve_from_cache(
        crate::connect::CachedSession {
            organization_id,
            workspace_id,
            session_id,
            token: &proxy_ctx.session_token,
        },
        policy_host,
        engine,
        cache,
    )
    .await
    .inspect_err(|error| {
        // Over or paused answers itself: the request does not move.
        if let crate::connect::ConnectError::Internal(error) = error {
            tracing::warn!(session_id, error = %format_args!("{error:#}"), "the session could not be read again to move to the next LLM key");
        }
    })
    .ok()?;
    let rule = now
        .injection_rules
        .iter()
        .find(|rule| {
            rule.llm
                .as_ref()
                .is_some_and(|key| key.id == next.id && !key.unavailable)
                && !rule.injections.is_empty()
                && inject::path_matches(path, &rule.path_pattern)
        })?
        .clone();
    Some((rule, now))
}

/// Whether a request is a model call, the only kind that moves to another
/// key. A refusal of anything else says nothing about the key's quota: an
/// API key asked for a sign-in's profile answers 401, an admin route 403.
/// A batch stays with its key, whose account then holds it.
#[must_use]
pub fn is_model_call(method: &hyper::Method, path_and_query: &str) -> bool {
    let path = path_and_query
        .split_once('?')
        .map_or(path_and_query, |(path, _)| path);
    method == hyper::Method::POST
        && matches!(
            path,
            "/v1/messages" | "/v1/messages/count_tokens" | "/v1/complete"
        )
}

/// The chained key that went on a request: the rule of a provider whose
/// keys chain that serves `path` and carries a credential.
#[must_use]
pub fn sent_key<'a>(rules: &'a [InjectionRule], path: &str) -> Option<&'a InjectionRule> {
    rules.iter().find(|rule| {
        rule.llm
            .as_ref()
            .is_some_and(|key| key.chains() && !key.unavailable)
            && !rule.injections.is_empty()
            && inject::path_matches(path, &rule.path_pattern)
    })
}

/// The request body, kept whole to be sent again with another key, and
/// the body to send first. `None` for a body longer than [`MAX_KEPT_BODY`],
/// or not all come within [`KEEP_WITHIN`]: it is sent once, as a stream,
/// what was read of it first.
pub async fn keep_body(
    body: reqwest::Body,
    headers: &HeaderMap,
) -> anyhow::Result<(reqwest::Body, Option<Bytes>)> {
    let declared = headers
        .get(hyper::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok());
    if declared.is_some_and(|len| len > MAX_KEPT_BODY) {
        return Ok((body, None));
    }
    let deadline = tokio::time::Instant::now() + KEEP_WITHIN;
    let mut stream = http_body_util::BodyDataStream::new(body);
    // Grown as the bytes come: a declared length alone reserves no more
    // than the first stretch of it.
    let mut kept = Vec::with_capacity(declared.unwrap_or(0).min(FIRST_RESERVE));
    // A stream's next chunk is not lost when its wait is given up.
    while let Ok(chunk) = tokio::time::timeout_at(deadline, stream.next()).await {
        let Some(chunk) = chunk else {
            let kept = Bytes::from(kept);
            return Ok((reqwest::Body::from(kept.clone()), Some(kept)));
        };
        kept.extend_from_slice(&chunk.context("reading the request body")?);
        if kept.len() > MAX_KEPT_BODY {
            break;
        }
    }
    let read = futures_util::stream::once(async move { Ok(Bytes::from(kept)) });
    Ok((reqwest::Body::wrap_stream(read.chain(stream)), None))
}

/// `rules` with `from`'s key swapped for `to`: what the request is sent
/// with next. Every other rule (a custom secret on the same host, an app)
/// stays as it was.
#[must_use]
pub fn swap_key(
    rules: &[InjectionRule],
    from: &InjectionRule,
    to: &InjectionRule,
) -> Vec<InjectionRule> {
    rules
        .iter()
        .filter(|rule| rule.llm != from.llm)
        .cloned()
        .chain(std::iter::once(to.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;
    use inject::Injection;

    const NOW_SECS: u64 = 1_800_000_000;

    fn now() -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(NOW_SECS)
    }

    fn key(id: &str, subscription: bool) -> LlmKey {
        LlmKey {
            id: id.to_string(),
            name: id.to_string(),
            provider: "anthropic".to_string(),
            rank: 0,
            subscription,
            unavailable: false,
            version: 1,
            deferred: false,
        }
    }

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.insert(*name, HeaderValue::from_str(value).expect("a header value"));
        }
        headers
    }

    fn verdict(
        key: &LlmKey,
        status: u16,
        pairs: &[(&'static str, &str)],
        body: Option<&str>,
    ) -> Verdict {
        judge(
            key,
            StatusCode::from_u16(status).expect("a status"),
            &headers(pairs),
            body.map(str::as_bytes),
            now(),
        )
    }

    fn rests_for(secs: u64, reason: RestReason) -> Verdict {
        resting(Duration::from_secs(secs), reason)
    }

    #[test]
    fn a_used_up_window_rests_until_it_opens() {
        let reset = (NOW_SECS + 3_600).to_string();
        let used_up = [
            ("anthropic-ratelimit-unified-status", "rejected"),
            ("anthropic-ratelimit-unified-reset", reset.as_str()),
        ];
        assert_eq!(
            verdict(&key("sub", true), 429, &used_up, None),
            rests_for(3_600, RestReason::PlanLimitReached)
        );
        // No reset: a short rest.
        assert_eq!(
            verdict(&key("sub", true), 429, &used_up[..1], None),
            rests_for(300, RestReason::PlanLimitReached)
        );
        // A reset a month away rests no longer than eight days.
        let far = (NOW_SECS + 30 * 24 * 3_600).to_string();
        assert_eq!(
            verdict(
                &key("sub", true),
                429,
                &[
                    used_up[0],
                    ("anthropic-ratelimit-unified-reset", far.as_str())
                ],
                None
            ),
            rests_for(8 * 24 * 3_600, RestReason::PlanLimitReached)
        );
    }

    #[test]
    fn a_rate_limit_rests_by_its_retry_after() {
        let api_key = key("api", false);
        assert_eq!(
            verdict(&api_key, 429, &[("retry-after", "30")], None),
            rests_for(30, RestReason::RateLimited)
        );
        assert_eq!(
            verdict(&api_key, 429, &[("retry-after", "0")], None),
            rests_for(1, RestReason::RateLimited)
        );
        assert_eq!(
            verdict(&api_key, 429, &[("retry-after", "86400")], None),
            rests_for(600, RestReason::RateLimited)
        );
        assert_eq!(
            verdict(&api_key, 429, &[], None),
            rests_for(60, RestReason::RateLimited)
        );
    }

    /// A subscription answers anything but Claude Code with a bare 429: the
    /// request moves on, and the key does not rest.
    #[test]
    fn a_bare_429_on_a_subscription_moves_on_without_a_rest() {
        assert_eq!(
            verdict(&key("sub", true), 429, &[], None),
            Verdict::MovesOn(Refusal::RefusedForThisRequest)
        );
    }

    #[test]
    fn a_refused_key_or_no_credit_rests_and_a_forbidden_one_moves_on() {
        let api_key = key("api", false);
        assert_eq!(
            verdict(&api_key, 401, &[], None),
            rests_for(300, RestReason::KeyRefused)
        );
        let no_credit = r#"{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}"#;
        assert_eq!(
            verdict(&api_key, 400, &[], Some(no_credit)),
            rests_for(1_800, RestReason::NoCredit)
        );
        let forbidden = r#"{"type":"error","error":{"type":"permission_error","message":"no"}}"#;
        assert_eq!(
            verdict(&api_key, 403, &[], Some(forbidden)),
            Verdict::MovesOn(Refusal::NotPermitted)
        );
    }

    /// What another key would not change stands: the agent gets it.
    #[test]
    fn other_answers_stand() {
        let api_key = key("api", false);
        for status in [200, 404, 413, 500, 503, 529] {
            assert_eq!(
                verdict(&api_key, status, &[], None),
                Verdict::Stands,
                "{status}"
            );
        }
        let bad = r#"{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: too big"}}"#;
        assert_eq!(verdict(&api_key, 400, &[], Some(bad)), Verdict::Stands);
        assert_eq!(verdict(&api_key, 400, &[], None), Verdict::Stands);
        assert_eq!(
            verdict(&api_key, 403, &[], Some("forbidden")),
            Verdict::Stands
        );
        // The words quoted back from the request are not a refusal of the
        // key: an agent cannot rest a key by sending them.
        let quoted = r#"{"type":"error","error":{"type":"invalid_request_error","message":"messages.0.content: unexpected 'Your credit balance is too low'"}}"#;
        assert_eq!(verdict(&api_key, 400, &[], Some(quoted)), Verdict::Stands);
        let not_json = "Your credit balance is too low";
        assert_eq!(verdict(&api_key, 400, &[], Some(not_json)), Verdict::Stands);
        let quoted_type = r#"{"type":"error","error":{"type":"invalid_request_error","message":"permission_error"}}"#;
        assert_eq!(
            verdict(&api_key, 403, &[], Some(quoted_type)),
            Verdict::Stands
        );
        // Only Anthropic's answers are read.
        let openai = LlmKey {
            provider: "openai".to_string(),
            ..key("oa", false)
        };
        assert_eq!(verdict(&openai, 429, &[], None), Verdict::Stands);
    }

    #[test]
    fn a_gzipped_refusal_is_read() {
        use std::io::Write as _;
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(
            br#"{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}"#,
        )
        .expect("gzip");
        let body = gz.finish().expect("gzip");
        assert_eq!(
            judge(
                &key("api", false),
                StatusCode::BAD_REQUEST,
                &headers(&[("content-encoding", "gzip")]),
                Some(&body),
                now()
            ),
            rests_for(1_800, RestReason::NoCredit)
        );
    }

    fn chained_rule(id: &str) -> InjectionRule {
        InjectionRule {
            path_pattern: "*".to_string(),
            injections: vec![Injection::SetHeader {
                name: "x-api-key".to_string(),
                value: id.to_string().into(),
            }],
            secret: None,
            llm: Some(key(id, false)),
            service: Some(common::service_ref::ServiceRef::secret(id)),
            allow_plain_http: false,
        }
    }

    /// What a request went with on `key`: its rule, carrying the key's id
    /// as its value.
    fn sent(key: LlmKey) -> InjectionRule {
        InjectionRule {
            llm: Some(key.clone()),
            ..chained_rule(&key.id)
        }
    }

    #[test]
    fn only_a_model_call_moves() {
        use hyper::Method;
        for path in [
            "/v1/messages",
            "/v1/messages?beta=true",
            "/v1/messages/count_tokens",
            "/v1/complete",
        ] {
            assert!(is_model_call(&Method::POST, path), "{path}");
        }
        for (method, path) in [
            (Method::GET, "/v1/messages"),
            (Method::GET, "/api/oauth/profile"),
            (Method::POST, "/api/event_logging/v2/batch"),
            (Method::POST, "/v1/messages/batches"),
            (Method::GET, "/v1/models"),
            (Method::POST, "/v1/messagesx"),
        ] {
            assert!(!is_model_call(&method, path), "{method} {path}");
        }
    }

    #[tokio::test]
    async fn a_rest_is_read_until_it_ends_and_only_in_its_organization() {
        let cache = cache::in_memory();
        let rules = vec![chained_rule("a"), chained_rule("b")];
        rest(
            &*cache,
            "org",
            &sent(key("a", false)),
            Duration::from_secs(60),
            RestReason::RateLimited,
            now(),
        )
        .await;

        let read = rests(&*cache, "org", None, &rules, now()).await;
        let wakes = (NOW_SECS + 60) * 1_000;
        assert_eq!(read, Rests::from([("a".to_string(), wakes)]));
        assert!(rests(&*cache, "other-org", None, &rules, now())
            .await
            .is_empty());
        let later = now() + Duration::from_secs(61);
        assert!(rests(&*cache, "org", None, &rules, later).await.is_empty());
        // A single key has nowhere to move: its rest is not read.
        assert!(rests(&*cache, "org", None, &rules[..1], now())
            .await
            .is_empty());
    }

    /// A key at its value's next version, as a session reads it after a
    /// person replaced the value, or the sign-in refreshed it.
    fn chained_rule_at(id: &str, version: i32) -> InjectionRule {
        let mut rule = chained_rule(id);
        if let Some(key) = rule.llm.as_mut() {
            key.version = version;
        }
        rule
    }

    #[tokio::test]
    async fn a_refused_sign_in_rests_only_the_value_that_was_sent() {
        let cache = cache::in_memory();
        // Both refused at version 1: "a" for its sign-in, "b" for its plan.
        for (id, reason) in [
            ("a", RestReason::KeyRefused),
            ("b", RestReason::PlanLimitReached),
        ] {
            rest(
                &*cache,
                "org",
                &sent(key(id, true)),
                Duration::from_secs(60),
                reason,
                now(),
            )
            .await;
        }
        let wakes = (NOW_SECS + 60) * 1_000;
        let both = Rests::from([("a".to_string(), wakes), ("b".to_string(), wakes)]);
        let at_one = vec![chained_rule("a"), chained_rule("b")];
        assert_eq!(rests(&*cache, "org", None, &at_one, now()).await, both);

        // A new value: the old one's refusal no longer holds, the plan's does.
        let at_two = vec![chained_rule_at("a", 2), chained_rule_at("b", 2)];
        assert_eq!(
            rests(&*cache, "org", None, &at_two, now()).await,
            Rests::from([("b".to_string(), wakes)])
        );
        let read = |version| {
            let cache = &cache;
            async move {
                let keys = [("a".to_string(), version), ("b".to_string(), version)];
                rests_of(&**cache, "org", &keys, now())
                    .await
                    .unwrap()
                    .into_iter()
                    .map(|rest| rest.key_id)
                    .collect::<Vec<_>>()
            }
        };
        assert_eq!(read(1).await, ["a", "b"]);
        assert_eq!(read(2).await, ["b"]);
    }

    /// A key whose value is `value`, at the same version: what a session
    /// reads after the value changed in the secret manager it comes from.
    fn chained_rule_valued(id: &str, value: &str) -> InjectionRule {
        InjectionRule {
            injections: vec![Injection::SetHeader {
                name: "x-api-key".to_string(),
                value: value.to_string().into(),
            }],
            ..chained_rule(id)
        }
    }

    /// A value changed in a secret manager keeps its version: the refused
    /// sign-in's rest ends when the key is read with the new value, for the
    /// rests a person sees too. A plan's limit is the account's and stays.
    #[tokio::test]
    async fn a_refused_sign_in_ends_when_its_secret_manager_gives_a_new_value() {
        let cache = cache::in_memory();
        for (id, reason) in [
            ("a", RestReason::KeyRefused),
            ("b", RestReason::PlanLimitReached),
        ] {
            rest(
                &*cache,
                "org",
                &sent(key(id, true)),
                Duration::from_secs(300),
                reason,
                now(),
            )
            .await;
        }
        let wakes = (NOW_SECS + 300) * 1_000;
        let both = Rests::from([("a".to_string(), wakes), ("b".to_string(), wakes)]);
        let shown = || {
            let cache = &cache;
            async move {
                let keys = [("a".to_string(), 1), ("b".to_string(), 1)];
                rests_of(&**cache, "org", &keys, now())
                    .await
                    .unwrap()
                    .into_iter()
                    .map(|rest| rest.key_id)
                    .collect::<Vec<_>>()
            }
        };

        // The value that was refused, read again: it still rests.
        let same = vec![chained_rule("a"), chained_rule("b")];
        assert_eq!(rests(&*cache, "org", None, &same, now()).await, both);
        assert_eq!(shown().await, ["a", "b"]);

        // New values at the same version: "a" is tried, "b" still rests.
        let changed = vec![
            chained_rule_valued("a", "a-new"),
            chained_rule_valued("b", "b-new"),
        ];
        assert_eq!(
            rests(&*cache, "org", None, &changed, now()).await,
            Rests::from([("b".to_string(), wakes)])
        );
        // Reading a new value changes nothing shared: a session still on
        // the old one keeps passing it, and the rests shown, which never
        // read a value, show it until it ends.
        assert_eq!(rests(&*cache, "org", None, &same, now()).await, both);
        assert_eq!(shown().await, ["a", "b"]);
    }

    /// A session whose cache still holds an older value of a key from a
    /// secret manager is not sent with it once the new value is refused
    /// too: the rest keeps every value it refused, and a third is tried.
    #[tokio::test]
    async fn an_older_cached_value_still_rests_after_a_newer_refusal() {
        let cache = cache::in_memory();
        let refused = |value: &'static str, secs| {
            let cache = &cache;
            async move {
                rest(
                    &**cache,
                    "org",
                    &chained_rule_valued("a", value),
                    Duration::from_secs(secs),
                    RestReason::KeyRefused,
                    now(),
                )
                .await;
            }
        };
        let resting = |value: &'static str| {
            let cache = &cache;
            async move {
                let rules = vec![chained_rule_valued("a", value), chained_rule("b")];
                rests(&**cache, "org", None, &rules, now())
                    .await
                    .contains_key("a")
            }
        };
        refused("old", 300).await;
        refused("new", 60).await;
        assert!(resting("old").await, "the older value was sent again");
        assert!(resting("new").await);
        assert!(!resting("third").await, "a value nobody refused rests");
        // The older refusal's end is kept, not cut to the newer one's.
        let wakes = (NOW_SECS + 300) * 1_000;
        let rules = vec![chained_rule_valued("a", "new"), chained_rule("b")];
        assert_eq!(
            rests(&*cache, "org", None, &rules, now()).await,
            Rests::from([("a".to_string(), wakes)])
        );
    }

    /// The rest keeps a digest of the refused value under a salt of its own,
    /// never the value.
    #[tokio::test]
    async fn a_refused_sign_in_keeps_no_value() {
        let cache = cache::in_memory();
        let secret = "sk-ant-the-refused-value";
        rest(
            &*cache,
            "org",
            &chained_rule_valued("a", secret),
            Duration::from_secs(300),
            RestReason::KeyRefused,
            now(),
        )
        .await;
        let raw = cache.get_raw(&rest_key("org", "a")).await.expect("a rest");
        assert!(!raw.contains(secret), "{raw}");
        assert!(!raw.contains(&hex::encode(secret)), "{raw}");
        let held: Rest = serde_json::from_str(&raw).expect("a rest record");
        let refused = held.refused.first().expect("the refused value");
        assert!(refused.is(&chained_rule_valued("a", secret)));
        assert!(!refused.is(&chained_rule_valued("a", "sk-ant-another-value")));
    }

    /// The refused value is kept as a whole HMAC-SHA256 tag under its salt,
    /// so `is` checks it with `hmac::verify`, in constant time, and never
    /// compares two strings that say something of a secret.
    #[tokio::test]
    async fn a_refused_value_is_a_whole_hmac_tag_under_its_salt() {
        let cache = cache::in_memory();
        let sent = chained_rule_valued("a", "sk-ant-the-refused-value");
        rest(
            &*cache,
            "org",
            &sent,
            Duration::from_secs(300),
            RestReason::KeyRefused,
            now(),
        )
        .await;
        let held: Rest = cache
            .get(&rest_key("org", "a"))
            .await
            .expect("a rest record");
        let refused = held.refused.first().expect("the refused value");
        let salt = hex::decode(&refused.salt).expect("a hex salt");
        let tag = hex::decode(&refused.tag).expect("a hex tag");
        assert_eq!(salt.len(), SALT_LEN);
        assert_eq!(tag.len(), ring::digest::SHA256_OUTPUT_LEN);
        let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &salt);
        assert!(ring::hmac::verify(&key, &carried_values(&sent), &tag).is_ok());
    }

    #[tokio::test]
    async fn a_late_answer_for_an_older_value_never_cuts_a_newer_rest_short() {
        let cache = cache::in_memory();
        let at = |version| LlmKey {
            version,
            ..key("a", true)
        };
        let rules = vec![chained_rule_at("a", 2), chained_rule_at("b", 2)];
        let refused = |key, reason, secs| {
            let cache = &cache;
            async move {
                let rest_for = Duration::from_secs(secs);
                rest(&**cache, "org", &sent(key), rest_for, reason, now()).await;
            }
        };
        let read = || rests(&*cache, "org", None, &rules, now());
        let wakes_in = |secs: u64| Rests::from([("a".to_string(), (NOW_SECS + secs) * 1_000)]);
        refused(at(2), RestReason::KeyRefused, 60).await;
        assert_eq!(read().await, wakes_in(60));

        // Version 1's refused sign-in comes back later: version 2's rest stands.
        refused(at(1), RestReason::KeyRefused, 300).await;
        assert_eq!(read().await, wakes_in(60));

        // Version 2 refused again: its own later answer replaces it.
        refused(at(2), RestReason::KeyRefused, 120).await;
        assert_eq!(read().await, wakes_in(120));

        // A limit of the account, reported for version 1: a shorter one
        // leaves the rest, a longer one outlasts it, for every value.
        refused(at(1), RestReason::RateLimited, 30).await;
        assert_eq!(read().await, wakes_in(120));
        refused(at(1), RestReason::PlanLimitReached, 3600).await;
        assert_eq!(read().await, wakes_in(3600));
        // It keeps version 2's place: version 1's refused sign-in still
        // cannot cut it short.
        refused(at(1), RestReason::KeyRefused, 300).await;
        assert_eq!(read().await, wakes_in(3600));
    }

    #[tokio::test]
    async fn a_rest_keeps_its_reason_and_is_read_and_woken_only_in_its_organization() {
        let cache = cache::in_memory();
        rest(
            &*cache,
            "org",
            &sent(key("a", true)),
            Duration::from_secs(60),
            RestReason::PlanLimitReached,
            now(),
        )
        .await;
        // A record written before reasons were kept.
        cache
            .set_raw(
                &rest_key("org", "old"),
                &format!(r#"{{"wakes_ms":{}}}"#, (NOW_SECS + 30) * 1_000),
                30,
            )
            .await;
        let ids = ["old", "a", "none"].map(|id| (id.to_string(), 1));

        assert_eq!(
            rests_of(&*cache, "org", &ids, now()).await.unwrap(),
            vec![
                KeyRest {
                    key_id: "old".into(),
                    wakes_ms: (NOW_SECS + 30) * 1_000,
                    reason: None,
                },
                KeyRest {
                    key_id: "a".into(),
                    wakes_ms: (NOW_SECS + 60) * 1_000,
                    reason: Some(RestReason::PlanLimitReached),
                },
            ]
        );
        assert!(rests_of(&*cache, "other-org", &ids, now())
            .await
            .unwrap()
            .is_empty());
        let later = now() + Duration::from_secs(31);
        assert_eq!(
            rests_of(&*cache, "org", &ids, later).await.unwrap().len(),
            1
        );

        // Another organization wakes nothing. Its own wakes the key, twice
        // as well as once.
        wake(&*cache, "other-org", "a").await.unwrap();
        assert_eq!(
            rests_of(&*cache, "org", &ids, now()).await.unwrap().len(),
            2
        );
        wake(&*cache, "org", "a").await.unwrap();
        wake(&*cache, "org", "a").await.unwrap();
        assert_eq!(
            rests_of(&*cache, "org", &ids, now()).await.unwrap(),
            vec![KeyRest {
                key_id: "old".into(),
                wakes_ms: (NOW_SECS + 30) * 1_000,
                reason: None,
            }]
        );
    }

    /// A shared store that answers nothing: every read and delete fails.
    struct Down;

    #[async_trait::async_trait]
    impl CacheStore for Down {
        async fn get_raw(&self, _key: &str) -> Option<String> {
            None
        }
        async fn try_get_raw(&self, _key: &str) -> Result<Option<String>, StoreUnavailable> {
            Err(StoreUnavailable)
        }
        async fn set_raw(&self, _key: &str, _value: &str, _ttl_secs: u64) {}
        async fn del(&self, _key: &str) {}
        async fn try_del(&self, _key: &str) -> Result<(), StoreUnavailable> {
            Err(StoreUnavailable)
        }
        async fn del_by_prefix(&self, _prefix: &str) {}
        async fn del_by_parts(&self, _head: &str, _part: &str) {}
        async fn incr(&self, _key: &str, _ttl_secs: u64) -> Option<u64> {
            None
        }
        async fn incrby(&self, _key: &str, _amount: u64, _ttl_secs: u64) -> Option<u64> {
            None
        }
    }

    #[tokio::test]
    async fn a_store_that_cannot_answer_is_an_error_not_no_rest() {
        let ids = [("a".to_string(), 1)];
        assert_eq!(
            rests_of(&Down, "org", &ids, now()).await,
            Err(StoreUnavailable)
        );
        assert_eq!(wake(&Down, "org", "a").await, Err(StoreUnavailable));
        assert_eq!(rests_of(&Down, "org", &[], now()).await, Ok(vec![]));
    }

    #[tokio::test]
    async fn a_second_pass_over_keeps_the_keys_of_the_first() {
        let cache = cache::in_memory();
        let rules = vec![chained_rule("a"), chained_rule("b"), chained_rule("c")];
        pass_over(&*cache, "org", "s1", vec!["a".into()], now()).await;
        let then = now() + Duration::from_secs(30);
        pass_over(&*cache, "org", "s1", vec!["b".into()], then).await;

        // The first pass's key is kept with the second's, both for a whole
        // pass from then.
        let passed = (NOW_SECS + 30 + PASS_OVER.as_secs()) * 1_000;
        assert_eq!(
            rests(&*cache, "org", Some("s1"), &rules, then).await,
            Rests::from([("a".to_string(), passed), ("b".to_string(), passed)])
        );

        // A pass that ended is not carried into the next.
        let later = then + PASS_OVER + Duration::from_secs(1);
        pass_over(&*cache, "org", "s1", vec!["c".into()], later).await;
        assert_eq!(
            rests(&*cache, "org", Some("s1"), &rules, later)
                .await
                .into_keys()
                .collect::<Vec<_>>(),
            vec!["c".to_string()]
        );
    }

    #[test]
    fn a_rest_reason_is_written_in_snake_case() {
        for reason in [
            RestReason::PlanLimitReached,
            RestReason::RateLimited,
            RestReason::KeyRefused,
            RestReason::NoCredit,
        ] {
            let json = serde_json::to_string(&reason).unwrap();
            assert_eq!(json, format!("\"{}\"", reason.as_str()));
            assert_eq!(serde_json::from_str::<RestReason>(&json).unwrap(), reason);
        }
    }

    #[tokio::test]
    async fn a_session_passes_over_keys_for_a_while_and_no_other_session_does() {
        let cache = cache::in_memory();
        let rules = vec![chained_rule("a"), chained_rule("b"), chained_rule("c")];
        rest(
            &*cache,
            "org",
            &sent(key("a", false)),
            Duration::from_secs(600),
            RestReason::RateLimited,
            now(),
        )
        .await;
        pass_over(
            &*cache,
            "org",
            "s1",
            vec!["a".into(), "b".into(), "gone".into()],
            now(),
        )
        .await;

        // A rest that ends later than the pass keeps its own wake; a key no
        // longer the session's is left out.
        let passed = (NOW_SECS + PASS_OVER.as_secs()) * 1_000;
        let rested = (NOW_SECS + 600) * 1_000;
        assert_eq!(
            rests(&*cache, "org", Some("s1"), &rules, now()).await,
            Rests::from([("a".to_string(), rested), ("b".to_string(), passed)])
        );
        assert_eq!(
            rests(&*cache, "org", Some("s2"), &rules, now()).await,
            Rests::from([("a".to_string(), rested)])
        );
        assert_eq!(
            rests(&*cache, "other-org", Some("s1"), &rules, now()).await,
            Rests::new()
        );
        let later = now() + PASS_OVER + Duration::from_secs(1);
        assert_eq!(
            rests(&*cache, "org", Some("s1"), &rules, later).await,
            Rests::from([("a".to_string(), rested)])
        );
    }

    #[test]
    fn the_sent_key_is_swapped_and_every_other_rule_stays() {
        let other = InjectionRule {
            llm: None,
            ..chained_rule("custom")
        };
        let rules = vec![other.clone(), chained_rule("a")];
        let sent = sent_key(&rules, "/v1/messages").expect("a chained key");
        assert_eq!(sent.llm.as_ref().map(|k| k.id.as_str()), Some("a"));
        let swapped = swap_key(&rules, sent, &chained_rule("b"));
        assert_eq!(swapped, vec![other, chained_rule("b")]);
    }

    async fn kept(body: reqwest::Body, length: Option<usize>) -> (Vec<u8>, Option<Bytes>) {
        let mut headers = HeaderMap::new();
        if let Some(length) = length {
            headers.insert(hyper::header::CONTENT_LENGTH, HeaderValue::from(length));
        }
        let (body, kept) = keep_body(body, &headers).await.expect("a body");
        let sent = http_body_util::BodyExt::collect(body)
            .await
            .expect("the body")
            .to_bytes()
            .to_vec();
        (sent, kept)
    }

    #[tokio::test]
    async fn a_body_is_kept_whole_up_to_the_limit() {
        let (sent, kept_body) = kept(reqwest::Body::from("hello"), Some(5)).await;
        assert_eq!(sent, b"hello");
        assert_eq!(kept_body.as_deref(), Some(&b"hello"[..]));

        // Too long by its length: sent as it is, not kept.
        let (sent, kept_body) = kept(reqwest::Body::from("hello"), Some(MAX_KEPT_BODY + 1)).await;
        assert_eq!(sent, b"hello");
        assert!(kept_body.is_none());

        // Too long when read: what was read and the rest, whole.
        let chunk = Bytes::from(vec![7u8; MAX_KEPT_BODY / 2 + 1]);
        let chunks = futures_util::stream::iter(
            [chunk.clone(), chunk.clone(), Bytes::from_static(b"end")].map(Ok::<_, std::io::Error>),
        );
        let (sent, kept_body) = kept(reqwest::Body::wrap_stream(chunks), None).await;
        assert_eq!(sent.len(), chunk.len() * 2 + 3);
        assert!(sent.ends_with(b"end"));
        assert!(kept_body.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn a_body_too_slow_to_keep_goes_on_as_a_stream() {
        let head = futures_util::stream::once(async {
            Ok::<_, std::io::Error>(Bytes::from_static(b"head"))
        });
        let tail = futures_util::stream::once(async {
            tokio::time::sleep(KEEP_WITHIN * 2).await;
            Ok(Bytes::from_static(b"tail"))
        });
        let started = tokio::time::Instant::now();
        let (body, kept_body) = keep_body(
            reqwest::Body::wrap_stream(head.chain(tail)),
            &HeaderMap::new(),
        )
        .await
        .expect("a body");
        // Given up at the deadline, before the agent sent the rest.
        assert_eq!(started.elapsed(), KEEP_WITHIN);
        assert!(kept_body.is_none());
        let sent = http_body_util::BodyExt::collect(body)
            .await
            .expect("the body")
            .to_bytes();
        assert_eq!(&sent[..], b"headtail");
    }
}
