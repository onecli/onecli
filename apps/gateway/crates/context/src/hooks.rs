//! Request-path hooks: the checks a gateway build may add to every request.
//!
//! Each is a trait with a default implementation that adds nothing. The
//! composition root (`onecli_gateway::run`) installs the ones its binary
//! carries, once at startup, before the first request; the shared crates read
//! them through the accessors here and never know which build they run in.
//! Without an installation every accessor answers the default, so a test or
//! a build that installs nothing gets the plain gateway.

use std::sync::{Arc, OnceLock};

use http_body_util::{Either, Full};
use hyper::body::Bytes;
use hyper::header::HeaderValue;
use hyper::{Response, StatusCode};
use serde_json::Value;
use sqlx::PgPool;

use cache::CacheStore;
use db::PrincipalSet;

use crate::{ForwardResponseBody, ProxyContext};

/// The limit that lets nothing through: what a stored limit becomes when this
/// build cannot read or apply it. No limit a person sets has this shape, and
/// every build refuses it ([`RequestScope::allows_nothing`]).
#[must_use]
pub fn nothing_allowed() -> Value {
    serde_json::json!({ "nothingAllowed": true })
}

/// Whether `policy` is [`nothing_allowed`].
#[must_use]
pub fn is_nothing_allowed(policy: Option<&Value>) -> bool {
    policy.is_some_and(|p| p.get("nothingAllowed").is_some())
}

/// What a connection's credential may reach, per request.
///
/// A connection can carry a JSON policy (the rule's conditions) saying which
/// resources of its provider an agent may touch. The default never attaches
/// one, so every method below is a passthrough.
#[async_trait::async_trait]
pub trait RequestScope: Send + Sync {
    /// The policy to attach to a connection, from the organization's bound
    /// and the vault's selection. Default: none.
    fn attach(&self, _bound: Option<&Value>, _selection: Option<&Value>) -> Option<Value> {
        None
    }

    /// Whether a limit stored on a connection of `provider` is one this build
    /// can read and enforce. Default: never, so a limit left in the database
    /// refuses in a build that has no limits, and is not ignored.
    fn can_apply(&self, _provider: &str, _stored: &Value) -> bool {
        false
    }

    /// Two policies composed into one, while rules are folded. Default: the
    /// one that is present (the result is only ever read by [`attach`]).
    ///
    /// [`attach`]: RequestScope::attach
    fn compose(&self, a: Option<&Value>, b: Option<&Value>) -> Option<Value> {
        a.or(b).cloned()
    }

    /// Whether a policy allows nothing at all. Default: only the limit that
    /// could not be applied.
    fn allows_nothing(&self, policy: Option<&Value>) -> bool {
        is_nothing_allowed(policy)
    }

    /// The answer to a request whose policy allows nothing.
    fn allows_nothing_response(&self) -> Response<ForwardResponseBody> {
        forbidden(
            "resource_access_denied",
            "This request is outside the agent session's scope.",
        )
    }

    /// Whether a credential type is narrowed by minting a new token.
    fn mints_narrowed_token(&self, _cred_type: &str) -> bool {
        false
    }

    /// Whether a policy asks for a narrowed credential at all. Shared code
    /// reads the policy only through this. Default: never.
    fn wants_narrowed_token(&self, _policy: Option<&Value>) -> bool {
        false
    }

    /// Mint a token narrowed to `policy`. `None`: nothing to mint.
    async fn mint_narrowed_token(
        &self,
        _cred_type: &str,
        _creds: &Value,
        _policy: Option<&Value>,
    ) -> Option<anyhow::Result<(String, i64)>> {
        None
    }

    /// Whether a provider is narrowed by checking each request instead.
    fn checks_each_request(&self, _provider: &str) -> bool {
        false
    }

    /// Whether the per-request check needs the buffered request body.
    fn needs_body(&self, _policy: Option<&Value>, _host: &str, _method: &str, _path: &str) -> bool {
        false
    }

    /// Whether the check of this request would read its body under some limit,
    /// whatever the limit is now: a call that waits may meet a new one.
    fn may_need_body(&self, _host: &str, _method: &str, _path: &str) -> bool {
        false
    }

    /// Whether a request goes on from an earlier one and does not say what it
    /// reaches, so [`check`] lets it through on the word of that earlier
    /// check. Under another limit than that one's, it proves nothing.
    /// Default: no request does.
    ///
    /// [`check`]: RequestScope::check
    fn relies_on_an_earlier_check(&self, _host: &str, _path: &str) -> bool {
        false
    }

    /// Check one request against its policy. `Some` refuses it.
    async fn check(
        &self,
        _policy: Option<&Value>,
        _request: &ScopedRequest<'_>,
    ) -> Option<Refusal> {
        None
    }
}

/// The request a [`RequestScope::check`] judges.
pub struct ScopedRequest<'a> {
    pub host: &'a str,
    pub method: &'a str,
    pub path: &'a str,
    pub headers: &'a hyper::HeaderMap,
    pub body: Option<&'a [u8]>,
}

/// A request a hook refused: the answer, the name the activity feed shows,
/// and the reason for the log.
pub struct Refusal {
    pub response: Response<ForwardResponseBody>,
    pub rule_name: String,
    pub reason: String,
}

/// Who an agent acts for, beyond the users its workspace names directly.
#[async_trait::async_trait]
pub trait Identity: Send + Sync {
    /// Whether rules naming a group take part. Default: no.
    fn resolves_groups(&self) -> bool {
        false
    }

    /// The full principal set. `None` (the default): the shared direct-user
    /// lookup answers.
    async fn principals(
        &self,
        _pool: &PgPool,
        _workspace_id: &str,
        _organization_id: &str,
    ) -> Option<anyhow::Result<PrincipalSet>> {
        None
    }
}

/// Which apps a workspace may reach.
#[async_trait::async_trait]
pub trait AppAccess: Send + Sync {
    /// Resolved at connect, cached with the connection state. Default: every
    /// app.
    async fn load(
        &self,
        _pool: &PgPool,
        _organization_id: &str,
        _workspace_id: &str,
    ) -> db::ReachableApps {
        db::ReachableApps::default()
    }

    /// The provider a request is refused for, if any. Default: none.
    fn refused_provider(
        &self,
        _host: &str,
        _path: &str,
        _apps: &db::ReachableApps,
    ) -> Option<String> {
        None
    }

    /// The answer to a refused request.
    fn refusal(
        &self,
        provider: &str,
        _method: &str,
        _path: &str,
        _host: &str,
    ) -> Response<ForwardResponseBody> {
        forbidden(
            "app_unavailable",
            &format!("The \"{provider}\" app is not available to this vault."),
        )
    }
}

/// The meter's answer before a credentialed call is sent.
pub enum Admit {
    /// Send it.
    Allow,
    /// Do not send it: answer the agent with this response.
    Refuse(Response<ForwardResponseBody>),
}

/// One credentialed call the upstream answered, as the meter records it.
/// Owned, so the meter can hand it to a task of its own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeteredCall {
    pub organization_id: String,
    pub vault_id: Option<String>,
    pub session_id: Option<String>,
    /// Made once per request by the gateway, never read from the request.
    pub request_id: String,
    /// The organization's usage tier label, as resolved for the request.
    pub plan: String,
}

/// A meter on the credentialed calls an organization makes: asked before a
/// call is sent, told after the upstream answered. Default: every call is
/// allowed and nothing is recorded.
#[async_trait::async_trait]
pub trait UsageMeter: Send + Sync {
    /// The store the meter counts in, given once at startup, when the
    /// gateway's stores exist. Default: the meter keeps nothing.
    fn attach_store(&self, _store: Arc<dyn CacheStore>) {}

    /// The database the meter may write its own records to, given once at
    /// startup. Default: the meter writes none.
    fn attach_pool(&self, _pool: PgPool) {}

    /// Told once at shutdown, after the connections have drained, to write
    /// what it still holds within `deadline`. Default: nothing to write.
    async fn shutdown(&self, _deadline: std::time::Duration) {}

    /// The organization's usage tier label, passed back to `admit` and on each
    /// `record`. Default: "" (the shared build has no tiers).
    async fn usage_tier(&self, _org_id: &str) -> String {
        String::new()
    }

    /// Asked after every refusal and after any approval wait, just before
    /// the call is sent. It reads and never writes.
    async fn admit(&self, _ctx: &ProxyContext, _host: &str, _plan: &str) -> Admit {
        Admit::Allow
    }

    /// Told once the upstream answered, with any status. Not async on
    /// purpose: the request never waits for a counter to be written, so an
    /// implementation hands the call off and returns.
    fn record(&self, _call: MeteredCall) {}
}

/// Routes a build adds to the gateway's control API, mounted beside the
/// shared ones. Default: none.
pub type ExtraRoutes = fn(axum::Router<crate::GatewayState>) -> axum::Router<crate::GatewayState>;

static EXTRA_ROUTES: OnceLock<ExtraRoutes> = OnceLock::new();

pub fn install_extra_routes(mount: ExtraRoutes) {
    if EXTRA_ROUTES.set(mount).is_err() {
        panic!("extra routes hook installed twice");
    }
}

/// The router with the build's extra routes mounted.
pub fn mount_extra_routes(
    router: axum::Router<crate::GatewayState>,
) -> axum::Router<crate::GatewayState> {
    match EXTRA_ROUTES.get() {
        Some(mount) => mount(router),
        None => router,
    }
}

/// The organization services a vault may use besides its own: read once when
/// the vault's credentials load, cached with them, never per request.
#[async_trait::async_trait]
pub trait SharedServices: Send + Sync {
    /// The services shared with `vault_id` of `organization_id`. An error fails
    /// the connect closed. Default: none, so a vault draws from its own rows.
    async fn load(
        &self,
        _pool: &PgPool,
        _organization_id: &str,
        _vault_id: &str,
    ) -> anyhow::Result<db::SharedServices> {
        Ok(db::SharedServices::default())
    }
}

struct Plain;
impl RequestScope for Plain {}
impl Identity for Plain {}
impl AppAccess for Plain {}
impl UsageMeter for Plain {}
impl SharedServices for Plain {}

static REQUEST_SCOPE: OnceLock<Box<dyn RequestScope>> = OnceLock::new();
static IDENTITY: OnceLock<Box<dyn Identity>> = OnceLock::new();
static APP_ACCESS: OnceLock<Box<dyn AppAccess>> = OnceLock::new();
static USAGE_METER: OnceLock<Box<dyn UsageMeter>> = OnceLock::new();
static SHARED_SERVICES: OnceLock<Box<dyn SharedServices>> = OnceLock::new();
static PLAIN: Plain = Plain;

/// Install a hook. A second installation is a startup-order bug: it panics.
fn install<T: ?Sized>(slot: &OnceLock<Box<T>>, hook: Box<T>, what: &str) {
    if slot.set(hook).is_err() {
        panic!("{what} hook installed twice");
    }
}

pub fn install_request_scope(hook: Box<dyn RequestScope>) {
    install(&REQUEST_SCOPE, hook, "request scope");
}
pub fn install_identity(hook: Box<dyn Identity>) {
    install(&IDENTITY, hook, "identity");
}
pub fn install_app_access(hook: Box<dyn AppAccess>) {
    install(&APP_ACCESS, hook, "app access");
}
pub fn install_usage_meter(hook: Box<dyn UsageMeter>) {
    install(&USAGE_METER, hook, "usage meter");
}
pub fn install_shared_services(hook: Box<dyn SharedServices>) {
    install(&SHARED_SERVICES, hook, "shared services");
}

#[must_use]
pub fn request_scope() -> &'static dyn RequestScope {
    REQUEST_SCOPE
        .get()
        .map_or(&PLAIN as &dyn RequestScope, |h| h.as_ref())
}
#[must_use]
pub fn identity() -> &'static dyn Identity {
    IDENTITY
        .get()
        .map_or(&PLAIN as &dyn Identity, |h| h.as_ref())
}
#[must_use]
pub fn app_access() -> &'static dyn AppAccess {
    APP_ACCESS
        .get()
        .map_or(&PLAIN as &dyn AppAccess, |h| h.as_ref())
}
#[must_use]
pub fn usage_meter() -> &'static dyn UsageMeter {
    USAGE_METER
        .get()
        .map_or(&PLAIN as &dyn UsageMeter, |h| h.as_ref())
}
#[must_use]
pub fn shared_services() -> &'static dyn SharedServices {
    SHARED_SERVICES
        .get()
        .map_or(&PLAIN as &dyn SharedServices, |h| h.as_ref())
}

/// A 403 with a JSON `{error, message}` body and `x-should-retry: false`,
/// the shape of the gateway's other policy refusals.
#[must_use]
pub fn forbidden(error: &str, message: &str) -> Response<ForwardResponseBody> {
    let body = serde_json::json!({ "error": error, "message": message }).to_string();
    let mut resp = Response::new(Either::Left(Full::new(Bytes::from(body))));
    *resp.status_mut() = StatusCode::FORBIDDEN;
    resp.headers_mut()
        .insert("content-type", HeaderValue::from_static("application/json"));
    resp.headers_mut()
        .insert("x-should-retry", HeaderValue::from_static("false"));
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Nothing installed: every hook adds nothing.
    #[tokio::test]
    async fn the_defaults_add_nothing() {
        let policy = serde_json::json!({ "repositories": [] });
        let scope = request_scope();
        assert_eq!(scope.attach(Some(&policy), Some(&policy)), None);
        assert_eq!(scope.compose(Some(&policy), None), Some(policy.clone()));
        assert!(!scope.allows_nothing(Some(&policy)));
        assert!(!scope.mints_narrowed_token("github-app"));
        assert!(!scope.checks_each_request("dropbox"));
        assert!(!scope.needs_body(Some(&policy), "api.dropboxapi.com", "POST", "/2/files"));
        assert!(!scope.may_need_body("api.dropboxapi.com", "POST", "/2/files"));
        assert!(!scope.relies_on_an_earlier_check("api.dropboxapi.com", "/2/files"));
        let headers = hyper::HeaderMap::new();
        let request = ScopedRequest {
            host: "api.dropboxapi.com",
            method: "POST",
            path: "/2/files",
            headers: &headers,
            body: None,
        };
        assert!(scope.check(Some(&policy), &request).await.is_none());

        assert!(!identity().resolves_groups());
        let restricted = db::ReachableApps {
            restricted: true,
            providers: Vec::new(),
        };
        assert!(app_access()
            .refused_provider("api.github.com", "/user", &restricted)
            .is_none());
    }

    /// Nothing installed: the meter allows every call, on any tier label,
    /// and keeps nothing of a recorded call or of the store it is given.
    #[tokio::test]
    async fn the_default_meter_allows_and_records_nothing() {
        let ctx = ProxyContext {
            workspace_id: Some("ws".into()),
            organization_id: Some("org".into()),
            session_id: Some("session".into()),
            session_name: None,
            session_token: "not-a-onecli-token".into(),
            unclaimed_until_ms: None,
        };
        let store = cache::in_memory();
        let meter = usage_meter();
        meter.attach_store(store.clone());
        for plan in ["free", "pro", ""] {
            for _ in 0..3 {
                assert!(matches!(
                    meter.admit(&ctx, "api.github.com", plan).await,
                    Admit::Allow
                ));
                meter.record(MeteredCall {
                    organization_id: "org".into(),
                    vault_id: None,
                    session_id: Some("session".into()),
                    request_id: "req".into(),
                    plan: plan.into(),
                });
            }
        }
        // The one handle here is the only one: the default kept no clone of
        // the store, so it has nowhere to count.
        assert_eq!(Arc::strong_count(&store), 1);
    }
}
