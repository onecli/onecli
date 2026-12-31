//! What the gateway would decide for a request, with nothing sent.
//!
//! [`check`] walks the steps a real request walks: the destination guard,
//! the session's rules, which stored secret and which app connection would
//! serve, then the policy decision. It stops before anything is read or
//! spent:
//!
//! - no value is read. Secrets are chosen from their stored rows
//!   ([`PolicyEngineExt::select_secrets_for_host`]) and connections are
//!   previewed ([`PolicyEngineExt::select_app_injection`]), so nothing is
//!   decrypted and no provider is asked for a token;
//! - no cache is read or written. The entry takes none, so every answer is
//!   read fresh and nothing of it is kept. The one thing kept for a check
//!   is outside it: the caller's count of how many an agent asked for
//!   ([`budget_spent`]), under a key no decision reads;
//! - no rate counter moves ([`policy_engine::preview`]);
//! - no usage is counted. The build's usage meter is asked what a real
//!   request would be told ([`UsageMeter::admit`], which reads and never
//!   writes) and is never told of a call;
//! - nothing is sent, and nothing is recorded as a request.
//!
//! The answer is advice. Whatever could not be decided without one of the
//! things above is [`CheckFailure::Undecided`], never "allowed".

use tracing::warn;

use cache::CacheStore;
use common::service_ref::ServiceRef;
use context::hooks::{Admit, UsageMeter};
use context::ProxyContext;
use inject::secret_inject;
use inject::InjectionRule;
use policy_engine::PreviewDecision;

use super::{
    secret_injection_rule, AppConnectionResult, AppResolve, AppResolveKind, PolicyEngine,
    PolicyEngineExt, SecretSelection,
};

/// The request asked about.
#[derive(Debug, Clone, Copy)]
pub struct CheckRequest<'a> {
    pub method: &'a str,
    pub url: &'a str,
    /// The service the request would name, as its `x-onecli-service-id`
    /// header or a `service-<id>` proxy user does: where more than one of
    /// the session's services could serve it, the check uses that one.
    pub service_id: Option<&'a str>,
}

/// What would happen to the request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckDecision {
    /// It would be sent, with a credential of the session's.
    Allowed,
    /// A rule of the session's vault, or a gateway rule, refuses it.
    Blocked,
    /// It would be held for a person.
    NeedsApproval,
    /// Nothing refuses it, and nothing the agent may use serves it: it
    /// would be sent with no credential.
    NoService,
    /// The destination is not one the gateway sends to.
    DestinationRefused,
}

impl CheckDecision {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Allowed => "allowed",
            Self::Blocked => "blocked",
            Self::NeedsApproval => "needs_approval",
            Self::NoService => "no_service",
            Self::DestinationRefused => "destination_refused",
        }
    }
}

/// The rule that decided. `id` is set for a rule of the session's own vault
/// only, as on a held request's row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckRule {
    pub id: Option<String>,
    pub name: String,
}

/// What an answer says of the rule that decided. A rule of the session's own
/// vault is named, with its id. A rule set above the vault is named only
/// when it blocks, as the refusal of the real request names it, and never
/// with its id.
fn rule_shown(matched: Option<policy::MatchedRule>, blocks: bool) -> Option<CheckRule> {
    let matched = matched?;
    match matched.workspace_logical_id() {
        Some(id) => Some(CheckRule {
            id: Some(id),
            name: matched.name,
        }),
        None if blocks => Some(CheckRule {
            id: None,
            name: matched.name,
        }),
        None => None,
    }
}

/// How many checks one session may ask for in a window.
pub const CHECKS_PER_WINDOW: u64 = 30;
pub const CHECK_WINDOW_SECS: u64 = 60;
/// Where the count of a session's checks is kept. No rule's rate counter
/// and no stored decision has a key that starts this way.
const BUDGET_KEY_PREFIX: &str = "check-budget:";

/// Count one check against the session's own budget of checks, and say how
/// long to wait when it is spent. A check costs database reads and no
/// request of the session's is counted by it, so it has a budget of its own.
/// This count is the one thing kept for a check: its key holds ids only,
/// and no request and no check is decided from it. A store that cannot
/// count lets the check through, as a rule's rate limit does.
pub async fn budget_spent(
    cache: &dyn CacheStore,
    organization_id: &str,
    session_id: &str,
) -> Option<u64> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let window = now / CHECK_WINDOW_SECS;
    let key = format!("{BUDGET_KEY_PREFIX}{organization_id}:{session_id}:{window}");
    match cache.incr(&key, CHECK_WINDOW_SECS).await {
        Some(count) if count > CHECKS_PER_WINDOW => Some(
            ((window + 1) * CHECK_WINDOW_SECS)
                .saturating_sub(now)
                .max(1),
        ),
        _ => None,
    }
}

/// The answer: ids, names and words only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckAnswer {
    pub decision: CheckDecision,
    /// The service whose credential the request would carry.
    pub service: Option<ServiceRef>,
    pub rule: Option<CheckRule>,
    pub reason: String,
    /// Set when the usage meter refuses (the code as the meter gave it),
    /// when the vault has a service for the host that gives the session
    /// nothing (`not_in_session`, `permission_not_set`, `permission_never`),
    /// or when the request names a service the session has none of for it
    /// (`service_not_found`): the code a real request would be answered with.
    pub code: Option<String>,
    /// The link a person opens to fix what the answer says: the same link
    /// the real request's error carries ([`crate::links`]). `None` when
    /// nothing is for a person to do.
    pub url: Option<String>,
    /// The app the request is for, when known.
    pub app: Option<CheckApp>,
}

/// The app an answer is about.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckApp {
    pub id: String,
    pub name: String,
}

impl CheckApp {
    fn of(provider: Option<&str>, hostname: &str, path: &str) -> Option<Self> {
        crate::links::app_for(provider, hostname, path).map(|(id, name)| Self {
            id: id.to_string(),
            name: name.to_string(),
        })
    }
}

/// Why there is no answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckFailure {
    /// Not an `http://` or `https://` address with a host.
    InvalidUrl,
    /// The gateway could not decide. The words say why, with no detail of
    /// the failure.
    Undecided(&'static str),
}

const RULES_UNREADABLE: &str = "This agent session's rules could not be read.";
const SERVICES_UNREADABLE: &str = "The agent session's services could not be read.";
const MORE_THAN_ONE: &str =
    "More than one of the agent session's services serves this request, and the request names none. Ask again naming one by its id, as your services list shows it.";
const NEEDS_THE_CREDENTIAL: &str =
    "Which service serves this request can only be told with the service's credential, which a check never reads.";
const BROKEN_LINK: &str = "This agent session's link to its vault is broken.";
/// Said when the request names a service the session has none of for it.
const SERVICE_NOT_FOUND: &str = "The service this request names is not one of this agent session's services for this host. The request would be refused.";
/// Said when the session includes a service for the request and the vault
/// has set no permission for it.
const PERMISSION_NOT_SET: &str = "This agent session includes a service for this host, but what agents may do with it is not set. Ask your person to set it. The request would be sent with no credential.";
/// Said when the session includes a service for the request and the vault
/// has the whole service at never. Not "blocked": the request would go out.
const PERMISSION_NEVER: &str = "This agent session includes a service for this host, but this vault is set to never give it to agents. Only your person can change that. The request would be sent with no credential.";
/// Said when the meter refuses with a body that carries no words.
const METER_REFUSES: &str = "A usage limit refuses this request.";

/// The code and the words of the meter's refusal, read from the answer a
/// real request would get. So a check and that request cannot say two
/// things, and nothing here names what the meter counts.
async fn refusal_words(
    refusal: hyper::Response<context::ForwardResponseBody>,
) -> (Option<String>, String) {
    use http_body_util::BodyExt;

    let http_body_util::Either::Left(body) = refusal.into_body() else {
        return (None, METER_REFUSES.to_string());
    };
    let bytes = body
        .collect()
        .await
        .map(http_body_util::Collected::to_bytes)
        .unwrap_or_default();
    let Ok(told) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return (None, METER_REFUSES.to_string());
    };
    let word = |field: &str| told.get(field).and_then(|v| v.as_str()).map(str::to_string);
    (
        word("error"),
        word("message").unwrap_or_else(|| METER_REFUSES.to_string()),
    )
}

/// A store that holds nothing. The steps [`check`] shares with a real
/// request take a cache. They are given this one, so a check cannot reach
/// the gateway's.
struct NoStore;

#[async_trait::async_trait]
impl CacheStore for NoStore {
    async fn get_raw(&self, _key: &str) -> Option<String> {
        None
    }
    async fn set_raw(&self, _key: &str, _value: &str, _ttl_secs: u64) {}
    async fn del(&self, _key: &str) {}
    async fn del_by_prefix(&self, _prefix: &str) {}
    async fn del_by_parts(&self, _head: &str, _part: &str) {}
    async fn incr(&self, _key: &str, _ttl_secs: u64) -> Option<u64> {
        None
    }
    async fn incrby(&self, _key: &str, _amount: u64, _ttl_secs: u64) -> Option<u64> {
        None
    }
}

/// What the gateway would decide for `request` made by `agent`. See the
/// module text for what it never does.
pub async fn check(
    engine: &PolicyEngine,
    session: &db::SessionRow,
    request: &CheckRequest<'_>,
) -> Result<CheckAnswer, CheckFailure> {
    check_with(
        engine,
        session,
        request,
        &NoStore,
        context::hooks::usage_meter(),
    )
    .await
}

/// A request that names a service the session has none of for it: the
/// real request is refused with `service_not_found`.
fn service_not_found() -> CheckAnswer {
    CheckAnswer {
        code: Some(crate::response::ERROR_SERVICE_NOT_FOUND.to_string()),
        ..answer(CheckDecision::Blocked, SERVICE_NOT_FOUND)
    }
}

fn answer(decision: CheckDecision, reason: impl Into<String>) -> CheckAnswer {
    CheckAnswer {
        decision,
        service: None,
        rule: None,
        reason: reason.into(),
        code: None,
        url: None,
        app: None,
    }
}

/// [`check`], with the store its shared steps are handed and the usage
/// meter that is asked. Only the tests pass others, to count what reaches
/// the store and to choose what the meter says.
async fn check_with(
    engine: &PolicyEngine,
    session: &db::SessionRow,
    request: &CheckRequest<'_>,
    cache: &dyn CacheStore,
    meter: &dyn UsageMeter,
) -> Result<CheckAnswer, CheckFailure> {
    let url = inject::settled_path::settled_url(request.url).ok_or(CheckFailure::InvalidUrl)?;
    let scheme = url.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(CheckFailure::InvalidUrl);
    }
    let Some(hostname) = url.host_str() else {
        return Err(CheckFailure::InvalidUrl);
    };
    let path = match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_string(),
    };
    let mut answer = decide(
        engine, session, request, &url, hostname, &path, cache, meter,
    )
    .await?;
    // An answer about a service names that service's app. Any other names
    // the app that owns the request's host, when one does.
    if answer.app.is_none() {
        answer.app = CheckApp::of(None, hostname, &path);
    }
    Ok(answer)
}

/// The steps of [`check_with`], on the parsed request.
#[allow(clippy::too_many_arguments)]
async fn decide(
    engine: &PolicyEngine,
    session: &db::SessionRow,
    request: &CheckRequest<'_>,
    url: &reqwest::Url,
    hostname: &str,
    path: &str,
    cache: &dyn CacheStore,
    meter: &dyn UsageMeter,
) -> Result<CheckAnswer, CheckFailure> {
    let scheme = url.scheme();
    let path = path.to_string();
    let method = request.method.to_ascii_uppercase();
    let vault_id = Some(session.workspace_id.as_str());

    // The destination guard, on the address alone. No name is looked up.
    if crate::egress::check_url(crate::egress::policy(), url.as_str()).is_err() {
        return Ok(answer(
            CheckDecision::DestinationRefused,
            "The gateway does not send to this address.",
        ));
    }
    if inject::settled_path::hides_dot_segment(&path) {
        return Ok(CheckAnswer {
            code: Some(crate::response::ERROR_UNCLEAR_PATH.to_string()),
            ..answer(
                CheckDecision::Blocked,
                crate::response::unclear_path_words(
                    &method,
                    path.split('?').next().unwrap_or(&path),
                ),
            )
        });
    }

    // The rules and the selection, as a real request resolves them, read
    // from the database every time.
    let profile_id = match session.access() {
        db::SessionAccess::Profile(id) => id,
        db::SessionAccess::Broken(_) => return Err(CheckFailure::Undecided(BROKEN_LINK)),
    };
    let rules_v2 = policy_engine::load_connect_v2(
        &engine.pool,
        &session.organization_id,
        &session.workspace_id,
        Some(profile_id.as_str()),
    )
    .await
    .map_err(|e| {
        warn!(session_id = %session.id, error = %e, "check: the rules could not be read");
        CheckFailure::Undecided(RULES_UNREADABLE)
    })?;
    let unreadable = |e: super::ConnectError| {
        warn!(session_id = %session.id, error = ?e, "check: the services could not be read");
        CheckFailure::Undecided(SERVICES_UNREADABLE)
    };
    let selection = super::session_selection(engine, session, &rules_v2)
        .await
        .map_err(unreadable)?;

    // The secrets: the same rows, the same LLM keys, the same rule shape,
    // with an empty value where the real build puts the secret's.
    let secrets = engine
        .select_secrets_for_host(session, hostname, &selection)
        .await
        .map_err(unreadable)?;
    let secret_rules: Vec<InjectionRule> = secrets
        .iter()
        .map(|secret| secret_injection_rule(secret, "", secret_inject::llm_key(secret, &secrets)))
        .collect();
    let app_connections = engine
        .resolve_app_connections(session, hostname, &selection)
        .await
        .map_err(unreadable)?;
    // A pin that names nothing here is refused before anything is chosen,
    // whatever else could serve the call, as a real request is.
    if super::unknown_pin_choices(
        request.service_id,
        &secret_rules,
        &app_connections,
        hostname,
    )
    .is_some()
    {
        return Ok(service_not_found());
    }
    // No key rests for a check, which reads no cache: it answers for the
    // key ranked first.
    let (secret_rules, app_pin) = match super::select_secret_rules(
        secret_rules,
        &app_connections,
        hostname,
        Some(&path),
        request.service_id,
        &inject::llm_choice::Rests::new(),
    ) {
        SecretSelection::Rules { rules, app_pin, .. } => (rules, app_pin),
        SecretSelection::Ambiguous(_) => return Err(CheckFailure::Undecided(MORE_THAN_ONE)),
        SecretSelection::NotFound(_) => return Ok(service_not_found()),
    };

    // The app connection that serves, chosen as a real request chooses it.
    let mut app_rules: Vec<InjectionRule> = Vec::new();
    let mut serving_connection: Option<String> = None;
    if !app_connections.is_empty() {
        let secrets_serve = inject::rules_serve_path(&secret_rules, Some(&path));
        match engine
            .select_app_injection(
                &app_connections,
                hostname,
                Some(&path),
                app_pin.as_deref(),
                &session.organization_id,
                &session.workspace_id,
                cache,
                AppResolve(AppResolveKind::Preview),
            )
            .await
        {
            Ok(AppConnectionResult::Rules {
                rules,
                connection_id,
                ..
            }) => {
                app_rules = rules;
                serving_connection = connection_id;
            }
            Ok(AppConnectionResult::NoConnections) => {}
            // A real request goes on with its secret rules alone here.
            Ok(_) | Err(_) if secrets_serve => {}
            Ok(AppConnectionResult::NotFound { .. }) => return Ok(service_not_found()),
            Ok(
                AppConnectionResult::Ambiguous { .. }
                | AppConnectionResult::MultipleProviders { .. },
            ) => return Err(CheckFailure::Undecided(MORE_THAN_ONE)),
            Ok(_) | Err(_) => return Err(CheckFailure::Undecided(NEEDS_THE_CREDENTIAL)),
        }
    }

    // A serving connection that may reach nothing refuses the request.
    let reaches_nothing = serving_connection
        .as_deref()
        .and_then(|id| app_connections.iter().find(|c| c.id == id))
        .is_some_and(super::reaches_nothing);
    if reaches_nothing {
        return Ok(answer(
            CheckDecision::Blocked,
            "This request is outside what this agent session's service may reach.",
        ));
    }

    let rules = inject::merge_injection_rules(app_rules, secret_rules);
    let has_injections = !rules.is_empty();

    let reachable = super::reachable_apps(engine, session).await;
    if let Some(provider) =
        context::hooks::app_access().refused_provider(hostname, &path, &reachable)
    {
        return Ok(answer(
            CheckDecision::Blocked,
            format!("The \"{provider}\" app is not available to this agent session's vault."),
        ));
    }

    if scheme == "http" && !inject::cleartext_allowed(&rules, [], false) {
        return Ok(answer(
            CheckDecision::Blocked,
            "The gateway does not send this credential over plain http.",
        ));
    }

    let ctx = ProxyContext {
        workspace_id: Some(session.workspace_id.clone()),
        organization_id: Some(session.organization_id.clone()),
        session_id: Some(session.id.clone()),
        session_name: None,
        session_token: String::new(),
        unclaimed_until_ms: session.unclaimed_until_ms,
    };
    let (decision, matched) = policy_engine::preview(
        &ctx,
        hostname,
        &method,
        &path,
        has_injections,
        policy::is_llm_host(hostname),
        serving_connection.as_deref(),
        &inject::secret_ids_on_path(&rules, &path),
        &rules_v2,
    );
    let rule = rule_shown(matched, matches!(decision, PreviewDecision::Blocked { .. }));

    // The service whose rule applies on this path, as the request log names it.
    let mut scratch_headers = hyper::HeaderMap::new();
    let mut scratch_path = path.clone();
    let (injection_count, services) =
        inject::apply_injections_tracked(&mut scratch_headers, &mut scratch_path, &rules);
    let service = services.into_iter().next();

    // An unclaimed account's request that would carry no credential is
    // refused where a real one is (`crate::unclaimed`): after a rule's
    // block, before anything can hold it. Its hourly count is a counter, and
    // a check moves none.
    let blocked = matches!(
        decision,
        PreviewDecision::Blocked { .. } | PreviewDecision::BlockedByDefault
    );
    if let Some(unclaimed_until_ms) = session
        .unclaimed_until_ms
        .filter(|_| injection_count == 0 && !blocked)
    {
        return Ok(CheckAnswer {
            decision: CheckDecision::Blocked,
            service: None,
            rule: None,
            reason: crate::response::claim_required_message(hostname, &path, unclaimed_until_ms),
            code: Some(crate::response::ERROR_CLAIM_REQUIRED.to_string()),
            url: None,
            app: None,
        });
    }

    let (decision, reason) = match decision {
        PreviewDecision::Blocked { rule_name } => (
            CheckDecision::Blocked,
            format!("The rule \"{rule_name}\" blocks this request."),
        ),
        PreviewDecision::BlockedByDefault => (
            CheckDecision::Blocked,
            "No rule allows this request.".to_string(),
        ),
        PreviewDecision::NeedsApproval { rule_id } if rule_id.is_empty() => (
            CheckDecision::NeedsApproval,
            "This request returns a secret, so a person must approve it.".to_string(),
        ),
        PreviewDecision::NeedsApproval { .. } => (
            CheckDecision::NeedsApproval,
            "A rule holds this request for a person's approval.".to_string(),
        ),
        PreviewDecision::Allow | PreviewDecision::AllowWithinLimit { .. } if service.is_none() => {
            // The vault may still have a service for it that gives this
            // session nothing: one the session does not include (the answer
            // names it, so the agent can ask), or one it includes whose
            // permission withholds it (the answer names it, so a person
            // sets it).
            let unused = engine
                .unused(session, hostname, &selection, &rules_v2)
                .await
                .map_err(unreadable)?;
            let unlisted = match unused.not_in_session {
                Some(super::OutOfSession::Secret(id)) => Some((ServiceRef::secret(id), None)),
                Some(super::OutOfSession::AppConnections(apps)) => {
                    super::unlisted_app_for(&apps, hostname, &path).map(|app| {
                        (
                            ServiceRef::app_connection(&app.service_id),
                            CheckApp::of(Some(&app.provider), hostname, &path),
                        )
                    })
                }
                None => None,
            };
            if let Some((service, app)) = unlisted {
                return Ok(CheckAnswer {
                    decision: CheckDecision::NoService,
                    reason: "The vault has a service for this host, but this agent session does not include it. A person can add it on the session's page. The request would be sent with no credential.".to_string(),
                    service: Some(service),
                    rule,
                    code: Some(crate::response::ERROR_NOT_IN_SESSION.to_string()),
                    url: Some(crate::links::session(Some(&session.id), vault_id)),
                    app,
                });
            }
            let withheld = super::withheld_for(&unused.withheld, hostname, &path);
            return Ok(match withheld {
                Some(withheld) => CheckAnswer {
                    decision: CheckDecision::NoService,
                    reason: match withheld.why {
                        super::Withholding::NotSet => PERMISSION_NOT_SET,
                        super::Withholding::Never => PERMISSION_NEVER,
                    }
                    .to_string(),
                    service: Some(match withheld.provider {
                        Some(_) => ServiceRef::app_connection(&withheld.service_id),
                        None => ServiceRef::secret(withheld.service_id.clone()),
                    }),
                    rule,
                    code: Some(crate::response::withheld_code(withheld.why).to_string()),
                    url: Some(crate::links::service(&withheld.service_id, vault_id)),
                    app: CheckApp::of(withheld.provider.as_deref(), hostname, &path),
                },
                None => CheckAnswer {
                    decision: CheckDecision::NoService,
                    service: None,
                    rule,
                    reason: "No service of this agent session serves this host and path. The request would be sent with no credential.".to_string(),
                    code: None,
                    url: Some(crate::links::add(
                        hostname,
                        &path,
                        vault_id,
                        Some(&session.id),
                    )),
                    app: None,
                },
            });
        }
        PreviewDecision::Allow => (
            CheckDecision::Allowed,
            "This agent session's rules allow this request. A rule that reads the request's body was judged without one."
                .to_string(),
        ),
        PreviewDecision::AllowWithinLimit { limit, window, .. } => {
            let named = match &rule {
                Some(rule) => format!("The rule \"{}\"", rule.name),
                None => "A rule".to_string(),
            };
            // "once per hour", "30 times per minute": never "1 times a hour".
            let times = if limit == 1 {
                "once".to_string()
            } else {
                format!("{limit} times")
            };
            (
                CheckDecision::Allowed,
                format!(
                    "{named} allows this request up to {times} per {window}. A check does not count, so it cannot tell whether that limit is used up."
                ),
            )
        }
    };

    // The usage meter, where a real request meets it: after every refusal
    // above, and only for a call that would be sent with a credential. A
    // request that would be held is not asked about: the real one waits for
    // a person first and meets the meter after. Asking reads and counts
    // nothing, and the meter is never told of a call here.
    if decision == CheckDecision::Allowed {
        let plan = super::usage_tier(meter, session).await;
        if let Admit::Refuse(refusal) = meter.admit(&ctx, hostname, &plan).await {
            let (code, reason) = refusal_words(refusal).await;
            return Ok(CheckAnswer {
                decision: CheckDecision::Blocked,
                service: None,
                rule: None,
                reason,
                code,
                url: None,
                app: None,
            });
        }
    }

    // A block by a rule links the session's page, as the real refusal does.
    let url = (decision == CheckDecision::Blocked)
        .then(|| crate::links::policy(Some(&session.id), vault_id));
    // The app of the connection that would serve, when one would.
    let app = serving_connection
        .as_deref()
        .and_then(|id| app_connections.iter().find(|c| c.id == id))
        .and_then(|c| CheckApp::of(Some(&c.provider), hostname, &path));
    Ok(CheckAnswer {
        decision,
        service,
        rule,
        reason,
        code: None,
        url,
        app,
    })
}

/// Against REAL PostgreSQL, gated on `GATEWAY_TEST_DATABASE_URL` like the
/// other gateway database tests:
///
///   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy check_pg
#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use sqlx::PgPool;

    use super::*;
    use crate::test_support::{
        lists, org, reset_sessions, session_row, test_pool, vault_profile, vault_profile_id,
        workspace, Listed,
    };

    const HOST: &str = "api.check.test";
    const GATED_HOST: &str = "acme.my.salesforce.com";
    /// Stands in for a stored value: no answer may carry it.
    const PLANTED: &str = "planted-value-41c7d09be2";

    /// A store that counts every call made to it, keeps the key of every
    /// count asked of it, and holds nothing.
    #[derive(Default)]
    struct CountingStore {
        calls: AtomicUsize,
        counted: std::sync::Mutex<Vec<String>>,
    }

    impl CountingStore {
        fn touch(&self) {
            self.calls.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[async_trait::async_trait]
    impl CacheStore for CountingStore {
        async fn get_raw(&self, _key: &str) -> Option<String> {
            self.touch();
            None
        }
        async fn set_raw(&self, _key: &str, _value: &str, _ttl_secs: u64) {
            self.touch();
        }
        async fn del(&self, _key: &str) {
            self.touch();
        }
        async fn del_by_prefix(&self, _prefix: &str) {
            self.touch();
        }
        async fn del_by_parts(&self, _head: &str, _part: &str) {
            self.touch();
        }
        async fn incr(&self, key: &str, _ttl_secs: u64) -> Option<u64> {
            self.touch();
            self.counted.lock().unwrap().push(key.to_string());
            None
        }
        async fn incrby(&self, _key: &str, _amount: u64, _ttl_secs: u64) -> Option<u64> {
            self.touch();
            None
        }
    }

    async fn reset(pool: &PgPool, prefix: &str) {
        reset_sessions(pool, prefix).await;
        let like = format!("{prefix}%");
        for sql in [
            "DELETE FROM policy_rule_targets WHERE rule_id LIKE $1",
            "DELETE FROM policy_rule_identities WHERE rule_id LIKE $1",
            "DELETE FROM policy_rules WHERE id LIKE $1",
            "DELETE FROM secrets WHERE id LIKE $1",
            "DELETE FROM app_connections WHERE id LIKE $1",
            "DELETE FROM access_profile_vaults WHERE vault_id LIKE $1",
            "DELETE FROM access_profiles WHERE id LIKE $1",
            "DELETE FROM vaults WHERE id LIKE $1",
            "DELETE FROM organizations WHERE id LIKE $1",
        ] {
            sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
        }
    }

    /// A vault with its profile and one session on it, which lists nothing
    /// yet. Returns the profile's id.
    async fn vault_with_session(pool: &PgPool, org_id: &str, vault: &str, session: &str) -> String {
        workspace(pool, vault, org_id).await;
        vault_profile(pool, vault, org_id).await;
        session_row(pool, session, vault, org_id).await;
        vault_profile_id(vault)
    }

    /// A generic secret of `vault` on `HOST`, holding `stored` as it is.
    async fn secret(pool: &PgPool, id: &str, vault: &str, stored: &str) {
        secret_on(pool, id, vault, stored, HOST).await;
    }

    /// A generic secret of `vault` on `host`, holding `stored` as it is.
    async fn secret_on(pool: &PgPool, id: &str, vault: &str, stored: &str, host: &str) {
        sqlx::query(
            "INSERT INTO secrets
               (id, scope, vault_id, name, type, encrypted_value, host_pattern,
                injection_config, updated_at)
             VALUES ($1, 'workspace', $2, $1, 'generic', $3, $4,
                     '{\"headerName\":\"x-test-key\"}'::jsonb, now())",
        )
        .bind(id)
        .bind(vault)
        .bind(stored)
        .bind(host)
        .execute(pool)
        .await
        .unwrap();
    }

    /// `PLANTED`, sealed as the product seals a secret's value.
    async fn sealed(engine: &PolicyEngine, org_id: &str, id: &str) -> String {
        engine
            .crypto
            .encrypt(PLANTED, &crypto::owners::SECRET_VALUE.owner(org_id, id))
            .await
            .unwrap()
    }

    struct Rule<'a> {
        id: &'a str,
        vault: &'a str,
        profile: &'a str,
        priority: i32,
        action: &'a str,
        require_approval: bool,
        rate_limit: Option<i32>,
        target: (&'a str, &'a [(&'a str, &'a str)]),
    }

    /// A published rule of `vault` naming its profile, with one target row
    /// given as column values.
    async fn rule(pool: &PgPool, rule: Rule<'_>) {
        sqlx::query(
            "INSERT INTO policy_rules
               (id, scope, vault_id, status, generation, priority, name, action,
                require_approval, rate_limit, rate_limit_window, updated_at)
             VALUES ($1, 'workspace', $2, 'published', 1, $3, $1, $4, $5, $6, $7, now())",
        )
        .bind(rule.id)
        .bind(rule.vault)
        .bind(rule.priority)
        .bind(rule.action)
        .bind(rule.require_approval)
        .bind(rule.rate_limit)
        .bind(rule.rate_limit.map(|_| "minute"))
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO policy_rule_identities (id, rule_id, access_profile_id)
             VALUES ($1 || '-i', $1, $2)",
        )
        .bind(rule.id)
        .bind(rule.profile)
        .execute(pool)
        .await
        .unwrap();
        let (kind, columns) = rule.target;
        let names: Vec<&str> = columns.iter().map(|(c, _)| *c).collect();
        let binds: Vec<String> = (0..columns.len()).map(|i| format!("${}", i + 3)).collect();
        let sql = format!(
            "INSERT INTO policy_rule_targets (id, rule_id, kind, {}) VALUES ($1 || '-t', $1, $2, {})",
            names.join(", "),
            binds.join(", ")
        );
        let mut query = sqlx::query(&sql).bind(rule.id).bind(kind);
        for (_, value) in columns {
            query = query.bind(*value);
        }
        query.execute(pool).await.unwrap();
    }

    struct World {
        engine: PolicyEngine,
        org: String,
        session: db::SessionRow,
        secret: String,
    }

    /// One organization, one vault, one session, one secret on `HOST` that a
    /// rule lets the agent use, and three more rules by path: a block, an
    /// approval and a rate limit.
    async fn world(prefix: &str, stored: Option<&str>) -> Option<World> {
        let pool = test_pool().await?;
        reset(&pool, prefix).await;
        let engine = PolicyEngine::test_with_pool(pool.clone(), std::time::Duration::from_secs(1));
        let id = |s: &str| format!("{prefix}{s}");
        let (o, vault, session_id, secret_id) = (id("org"), id("v"), id("session"), id("secret"));
        org(&pool, &o).await;
        let profile = vault_with_session(&pool, &o, &vault, &session_id).await;
        let value = match stored {
            Some(stored) => stored.to_string(),
            None => sealed(&engine, &o, &secret_id).await,
        };
        secret(&pool, &secret_id, &vault, &value).await;
        lists(&pool, &session_id, &o, Listed::Secret(&secret_id)).await;
        let base = |rule_id: &'static str| (id(rule_id), vault.clone(), profile.clone());
        let (rid, v, p) = base("r-secret");
        rule(
            &pool,
            Rule {
                id: &rid,
                vault: &v,
                profile: &p,
                priority: 50,
                action: "allow",
                require_approval: false,
                rate_limit: None,
                target: ("secret", &[("secret_id", &secret_id)]),
            },
        )
        .await;
        for (name, path, action, require_approval, rate_limit) in [
            ("r-block", "/blocked/*", "block", false, None),
            ("r-ask", "/ask/*", "allow", true, None),
            ("r-limit", "/limited/*", "allow", false, Some(1)),
        ] {
            let (rid, v, p) = base(name);
            rule(
                &pool,
                Rule {
                    id: &rid,
                    vault: &v,
                    profile: &p,
                    priority: 1,
                    action,
                    require_approval,
                    rate_limit,
                    target: ("network", &[("host_pattern", HOST), ("path_pattern", path)]),
                },
            )
            .await;
        }
        let session = db::find_session_by_id_in_organization(&pool, &o, &session_id)
            .await
            .unwrap()
            .expect("the session, by id in its organization");
        Some(World {
            engine,
            org: o,
            session,
            secret: secret_id,
        })
    }

    async fn ask(world: &World, method: &str, url: &str) -> Result<CheckAnswer, CheckFailure> {
        check(
            &world.engine,
            &world.session,
            &CheckRequest {
                method,
                url,
                service_id: None,
            },
        )
        .await
    }

    /// What a real request to `path` on `HOST` would get: the service its
    /// credential comes from, and the live decision. The decision counts
    /// against `cache`, as a real request does.
    async fn real(
        world: &World,
        path: &str,
        cache: &dyn CacheStore,
    ) -> (Option<ServiceRef>, policy::PolicyDecision) {
        let resolved = world
            .engine
            .resolve_naming(&world.session, HOST, &[])
            .await
            .expect("the real resolve");
        let mut headers = hyper::HeaderMap::new();
        let mut sent_path = path.to_string();
        let (_, services) = inject::apply_injections_tracked(
            &mut headers,
            &mut sent_path,
            &resolved.injection_rules,
        );
        let ctx = ProxyContext {
            workspace_id: Some(world.session.workspace_id.clone()),
            organization_id: Some(world.session.organization_id.clone()),
            session_id: Some(world.session.id.clone()),
            session_name: None,
            session_token: String::new(),
            unclaimed_until_ms: None,
        };
        let (decision, _) = policy_engine::evaluate(
            &ctx,
            HOST,
            "GET",
            path,
            policy::ConditionBody::None,
            !resolved.injection_rules.is_empty(),
            false,
            None,
            &inject::secret_ids_on_path(&resolved.injection_rules, path),
            cache,
            &resolved.policy_rules_v2,
        )
        .await;
        (services.into_iter().next(), decision)
    }

    /// Every decision word, and the service and rule each names.
    #[tokio::test]
    async fn check_pg_answers_each_decision() {
        let Some(world) = world("gwchk-d-", None).await else {
            return;
        };
        let url = |path: &str| format!("https://{HOST}{path}");
        let service = Some(ServiceRef::secret(&world.secret));

        let allowed = ask(&world, "GET", &url("/v1/things")).await.unwrap();
        assert_eq!(allowed.decision, CheckDecision::Allowed);
        assert_eq!(allowed.service, service);
        // The vault's own rule is named, with its id.
        let rule = allowed.rule.expect("the rule that allowed it");
        assert_eq!(rule.name, "gwchk-d-r-secret");
        assert!(rule.id.is_some());
        // Nothing for a person to do, and a host no app owns.
        assert_eq!(allowed.url, None);
        assert_eq!(allowed.app, None);
        let vault = &world.session.workspace_id;
        let base = context::dashboard_url();

        let blocked = ask(&world, "GET", &url("/blocked/x")).await.unwrap();
        assert_eq!(blocked.decision, CheckDecision::Blocked);
        assert_eq!(
            blocked.rule.map(|r| r.name),
            Some(format!("{}r-block", "gwchk-d-"))
        );
        // The session's page, as the real refusal links it.
        assert_eq!(
            blocked.url,
            Some(format!("{base}/v/{vault}?session={}", world.session.id))
        );

        let held = ask(&world, "POST", &url("/ask/x")).await.unwrap();
        assert_eq!(held.decision, CheckDecision::NeedsApproval);

        // A lower-case method is the same method.
        let limited = ask(&world, "get", &url("/limited/x")).await.unwrap();
        assert_eq!(limited.decision, CheckDecision::Allowed);
        assert!(
            limited.reason.contains("up to once per minute"),
            "{}",
            limited.reason
        );

        // A host nothing of the session's serves.
        let none = ask(&world, "GET", "https://api.elsewhere.test/v1")
            .await
            .unwrap();
        assert_eq!(none.decision, CheckDecision::NoService);
        assert_eq!(none.service, None);
        assert_eq!(
            none.url,
            Some(format!(
                "{base}/v/{vault}?add=api.elsewhere.test&session={}",
                world.session.id
            ))
        );

        // A known app's host: the answer names the app and links its
        // connect flow, the link the real request's `no_service` carries.
        let app = ask(&world, "POST", "https://api.resend.com/emails")
            .await
            .unwrap();
        assert_eq!(app.decision, CheckDecision::NoService);
        assert_eq!(
            app.app,
            Some(CheckApp {
                id: "resend".to_string(),
                name: "Resend".to_string()
            })
        );
        assert_eq!(
            app.url,
            Some(format!(
                "{base}/v/{vault}?add=resend&session={}",
                world.session.id
            ))
        );

        let refused = ask(&world, "GET", "https://10.0.0.1/v1").await.unwrap();
        assert_eq!(refused.decision, CheckDecision::DestinationRefused);

        for url in ["ftp://api.check.test/x", "not a url", "https://"] {
            assert_eq!(
                ask(&world, "GET", url).await,
                Err(CheckFailure::InvalidUrl),
                "{url}"
            );
        }
    }

    /// With two of the session's services on one host, the check names the
    /// one the request would name, as the real request's pin does. A pin
    /// naming none of them is refused, as the real request is, even where
    /// one service alone would serve the call.
    #[tokio::test]
    async fn check_pg_uses_the_service_the_request_names() {
        let prefix = "gwchk-pin-";
        let Some(world) = world(prefix, None).await else {
            return;
        };
        let url = format!("https://{HOST}/v1/things");
        let pinned = |service_id| CheckRequest {
            method: "GET",
            url: &url,
            service_id,
        };
        let refused_as_unknown = |answer: CheckAnswer| {
            assert_eq!(answer.decision, CheckDecision::Blocked);
            assert_eq!(
                answer.code.as_deref(),
                Some(crate::response::ERROR_SERVICE_NOT_FOUND)
            );
            assert_eq!(answer.service, None);
        };

        refused_as_unknown(
            check(
                &world.engine,
                &world.session,
                &pinned(Some("no-such-service")),
            )
            .await
            .unwrap(),
        );

        let pool = &world.engine.pool;
        let other = format!("{prefix}other");
        let vault = &world.session.workspace_id;
        secret(
            pool,
            &other,
            vault,
            &sealed(&world.engine, &world.org, &other).await,
        )
        .await;
        lists(pool, &world.session.id, &world.org, Listed::Secret(&other)).await;
        let rule_id = format!("{prefix}r-other");
        rule(
            pool,
            Rule {
                id: &rule_id,
                vault,
                profile: &vault_profile_id(vault),
                priority: 50,
                action: "allow",
                require_approval: false,
                rate_limit: None,
                target: ("secret", &[("secret_id", &other)]),
            },
        )
        .await;

        assert_eq!(
            check(&world.engine, &world.session, &pinned(None)).await,
            Err(CheckFailure::Undecided(MORE_THAN_ONE))
        );

        let named = check(&world.engine, &world.session, &pinned(Some(other.as_str())))
            .await
            .unwrap();
        assert_eq!(named.decision, CheckDecision::Allowed);
        assert_eq!(named.service, Some(ServiceRef::secret(&other)));

        refused_as_unknown(
            check(
                &world.engine,
                &world.session,
                &pinned(Some("no-such-service")),
            )
            .await
            .unwrap(),
        );
    }

    /// A session's two Anthropic keys on one host: a request naming none is
    /// checked against the default (the lower id), and one naming the other
    /// against that key, its service and its own permission. The keys are
    /// on a host of their own, away from the world's generic secret.
    #[tokio::test]
    async fn check_pg_names_the_llm_key_the_request_names() {
        let prefix = "gwchk-llm-";
        let Some(world) = world(prefix, None).await else {
            return;
        };
        let host = "api.llm-check.test";
        let pool = &world.engine.pool;
        let vault = &world.session.workspace_id;
        let (default, asked) = (format!("{prefix}key-a"), format!("{prefix}key-b"));
        for (key, require_approval) in [(&default, false), (&asked, true)] {
            sqlx::query(
                "INSERT INTO secrets
                   (id, scope, vault_id, name, type, encrypted_value, host_pattern, updated_at)
                 VALUES ($1, 'workspace', $2, $1, 'anthropic', $3, $4, now())",
            )
            .bind(key)
            .bind(vault)
            .bind(sealed(&world.engine, &world.org, key).await)
            .bind(host)
            .execute(pool)
            .await
            .unwrap();
            lists(pool, &world.session.id, &world.org, Listed::Secret(key)).await;
            let rule_id = format!("{key}-rule");
            rule(
                pool,
                Rule {
                    id: &rule_id,
                    vault,
                    profile: &vault_profile_id(vault),
                    priority: 50,
                    action: "allow",
                    require_approval,
                    rate_limit: None,
                    target: ("secret", &[("secret_id", key)]),
                },
            )
            .await;
            // A permission governs its own key, never a sibling's on the
            // host (`policy_engine::evaluate`): what a person's level is.
            sqlx::query("UPDATE policy_rules SET source = 'permission' WHERE id = $1")
                .bind(&rule_id)
                .execute(pool)
                .await
                .unwrap();
        }
        let url = format!("https://{host}/v1/messages");
        let naming = |service_id| CheckRequest {
            method: "POST",
            url: &url,
            service_id,
        };

        let unnamed = check(&world.engine, &world.session, &naming(None))
            .await
            .unwrap();
        assert_eq!(unnamed.decision, CheckDecision::Allowed);
        assert_eq!(unnamed.service, Some(ServiceRef::secret(&default)));

        let named = check(&world.engine, &world.session, &naming(Some(asked.as_str())))
            .await
            .unwrap();
        assert_eq!(named.decision, CheckDecision::NeedsApproval);
        assert_eq!(named.service, Some(ServiceRef::secret(&asked)));
    }

    /// A session of an unclaimed account: a request that would carry no
    /// credential is blocked with the code and the words the real one gets.
    /// One that carries the session's own, and one a rule blocks, are
    /// answered as for any session.
    #[tokio::test]
    async fn check_pg_tells_an_unclaimed_account_to_claim_where_nothing_would_be_added() {
        let Some(mut world) = world("gwchk-u-", None).await else {
            return;
        };
        // 22 Dec 2026, 10:00 UTC.
        sqlx::query(
            "UPDATE organizations SET unclaimed_until = '2026-12-22 10:00:00' WHERE id = $1",
        )
        .bind(&world.org)
        .execute(&world.engine.pool)
        .await
        .unwrap();
        world.session = db::find_session_by_id_in_organization(
            &world.engine.pool,
            &world.org,
            &world.session.id,
        )
        .await
        .unwrap()
        .expect("the session, now of an unclaimed organization");
        let url = |path: &str| format!("https://{HOST}{path}");

        let bare = ask(&world, "GET", "https://api.elsewhere.test/v1")
            .await
            .unwrap();
        assert_eq!(bare.decision, CheckDecision::Blocked);
        assert_eq!(bare.code.as_deref(), Some("claim_required"));
        assert_eq!(
            bare.reason,
            "api.elsewhere.test is not connected yet: this OneCLI account waits for your person to claim it. \
             It ends on 22 Dec. Run `onecli status` for the link, or send your person the one your sign-up gave you."
        );
        assert_eq!((bare.service, bare.rule), (None, None));

        let own = ask(&world, "GET", &url("/v1/things")).await.unwrap();
        assert_eq!((own.decision, own.code), (CheckDecision::Allowed, None));
        let held = ask(&world, "POST", &url("/ask/x")).await.unwrap();
        assert_eq!(
            (held.decision, held.code),
            (CheckDecision::NeedsApproval, None)
        );
        let blocked = ask(&world, "GET", &url("/blocked/x")).await.unwrap();
        assert_eq!(
            (blocked.decision, blocked.code),
            (CheckDecision::Blocked, None)
        );
        assert!(blocked.rule.is_some(), "the rule's own block, named");
    }

    /// A usage meter that writes down what it is asked and told, and
    /// refuses when told to.
    #[derive(Default)]
    struct TestMeter {
        refuse: bool,
        /// The organization, the host and the plan label of each question.
        asked: std::sync::Mutex<Vec<(Option<String>, String, String)>>,
        told: AtomicUsize,
    }

    const REFUSAL_CODE: &str = "meter_refused";
    const REFUSAL_WORDS: &str = "the test meter refused this call";

    #[async_trait::async_trait]
    impl UsageMeter for TestMeter {
        async fn admit(&self, ctx: &ProxyContext, host: &str, plan: &str) -> Admit {
            self.asked.lock().unwrap().push((
                ctx.organization_id.clone(),
                host.to_string(),
                plan.to_string(),
            ));
            if self.refuse {
                Admit::Refuse(context::hooks::forbidden(REFUSAL_CODE, REFUSAL_WORDS))
            } else {
                Admit::Allow
            }
        }

        fn record(&self, _call: context::hooks::MeteredCall) {
            self.told.fetch_add(1, Ordering::SeqCst);
        }
    }

    /// A meter that is the shared default and nothing more.
    struct DefaultMeter;
    impl UsageMeter for DefaultMeter {}

    async fn ask_with(world: &World, url: &str, meter: &dyn UsageMeter) -> CheckAnswer {
        let request = CheckRequest {
            method: "GET",
            url,
            service_id: None,
        };
        check_with(&world.engine, &world.session, &request, &NoStore, meter)
            .await
            .unwrap()
    }

    /// The meter is asked where a real request asks it: once for a call
    /// that would be sent with a credential, under the session's own
    /// organization and the meter's own tier for it (empty for a meter
    /// with no tiers). It is not asked about a request a
    /// rule blocks, one that would be held, one with no service, or one the
    /// destination guard refuses. It is never told of a call.
    #[tokio::test]
    async fn check_pg_asks_the_usage_meter_only_for_a_call_that_would_be_sent() {
        let Some(world) = world("gwchk-m-", None).await else {
            return;
        };
        let meter = TestMeter::default();
        let url = |path: &str| format!("https://{HOST}{path}");

        let allowed = ask_with(&world, &url("/v1/things"), &meter).await;
        assert_eq!(allowed.decision, CheckDecision::Allowed);
        assert_eq!(allowed.code, None);
        assert_eq!(
            meter.asked.lock().unwrap().clone(),
            vec![(Some(world.org.clone()), HOST.to_string(), String::new())]
        );

        for (address, decision) in [
            (url("/blocked/x"), CheckDecision::Blocked),
            (url("/ask/x"), CheckDecision::NeedsApproval),
            (
                "https://api.elsewhere.test/v1".to_string(),
                CheckDecision::NoService,
            ),
            (
                "https://10.0.0.1/v1".to_string(),
                CheckDecision::DestinationRefused,
            ),
        ] {
            let answer = ask_with(&world, &address, &meter).await;
            assert_eq!(answer.decision, decision, "{address}");
        }
        assert_eq!(meter.asked.lock().unwrap().len(), 1, "asked again");
        assert_eq!(meter.told.load(Ordering::SeqCst), 0, "told of a call");
    }

    /// A refusal by the meter is the check's answer, in the meter's own
    /// code and words, and it names no service: none would be used. What
    /// refuses before the meter still answers as itself.
    #[tokio::test]
    async fn check_pg_answers_the_usage_meters_refusal_in_its_own_words() {
        let Some(world) = world("gwchk-usage-", None).await else {
            return;
        };
        let meter = TestMeter {
            refuse: true,
            ..TestMeter::default()
        };
        let url = |path: &str| format!("https://{HOST}{path}");

        let refused = ask_with(&world, &url("/v1/things"), &meter).await;
        assert_eq!(
            refused,
            CheckAnswer {
                decision: CheckDecision::Blocked,
                service: None,
                rule: None,
                reason: REFUSAL_WORDS.to_string(),
                code: Some(REFUSAL_CODE.to_string()),
                url: None,
                app: None,
            }
        );

        let by_rule = ask_with(&world, &url("/blocked/x"), &meter).await;
        assert_eq!(by_rule.decision, CheckDecision::Blocked);
        assert_eq!(by_rule.code, None);
        assert!(by_rule.rule.is_some(), "the rule that blocks is named");
        let held = ask_with(&world, &url("/ask/x"), &meter).await;
        assert_eq!(held.decision, CheckDecision::NeedsApproval);
        assert_eq!(held.code, None);
        assert_eq!(meter.told.load(Ordering::SeqCst), 0, "told of a call");
    }

    /// With the shared default meter, which the public build runs, an
    /// allowed check stays allowed and carries no meter code.
    #[tokio::test]
    async fn check_pg_the_default_meter_changes_no_answer() {
        let Some(world) = world("gwchk-p-", None).await else {
            return;
        };
        let allowed = ask_with(&world, &format!("https://{HOST}/v1/things"), &DefaultMeter).await;
        assert_eq!(allowed.decision, CheckDecision::Allowed);
        assert_eq!(allowed.service, Some(ServiceRef::secret(&world.secret)));
        assert_eq!(allowed.code, None);
        assert!(allowed.rule.is_some());
    }

    /// A refusal with no words, or one that is not JSON, still answers.
    #[tokio::test]
    async fn a_refusal_with_no_words_gets_the_plain_ones() {
        use http_body_util::{Either, Full};
        use hyper::body::Bytes;

        let body = |text: &'static str| {
            hyper::Response::new(Either::Left(Full::new(Bytes::from_static(text.as_bytes()))))
        };
        assert_eq!(
            refusal_words(body(r#"{"error":"some_code"}"#)).await,
            (Some("some_code".to_string()), METER_REFUSES.to_string())
        );
        assert_eq!(
            refusal_words(body("not json")).await,
            (None, METER_REFUSES.to_string())
        );
        assert_eq!(
            refusal_words(body(r#"{"error":7,"message":"why"}"#)).await,
            (None, "why".to_string())
        );
    }

    /// The check and a real request name the same service and reach the same
    /// decision, for an allowed, a blocked and a held request.
    #[tokio::test]
    async fn check_pg_agrees_with_a_real_request() {
        let Some(world) = world("gwchk-r-", None).await else {
            return;
        };
        let cache = cache::in_memory();
        let mut seen = Vec::new();
        for path in ["/v1/things", "/blocked/x", "/ask/x"] {
            let (real_service, real_decision) = real(&world, path, &*cache).await;
            let answer = ask(&world, "GET", &format!("https://{HOST}{path}"))
                .await
                .unwrap();
            let real_word = match real_decision {
                policy::PolicyDecision::Allow => CheckDecision::Allowed,
                policy::PolicyDecision::ManualApproval { .. } => CheckDecision::NeedsApproval,
                _ => CheckDecision::Blocked,
            };
            assert_eq!(answer.decision, real_word, "{path}");
            assert_eq!(answer.service, real_service, "{path}: the service");
            assert_eq!(
                answer.service,
                Some(ServiceRef::secret(&world.secret)),
                "{path}"
            );
            seen.push(answer.decision);
        }
        assert_eq!(
            seen,
            [
                CheckDecision::Allowed,
                CheckDecision::Blocked,
                CheckDecision::NeedsApproval
            ]
        );
    }

    /// A whole check, its budget and its decision, on one store. The store
    /// sees one call for each check and no other: the count of the session's
    /// checks, under the budget's own key. Nothing is read from it, so no
    /// decision comes from a cache, and nothing else is written.
    /// After many checks of a rate-limited request, the one request the
    /// limit allows is still there.
    #[tokio::test]
    async fn check_pg_leaves_no_cache_entry_and_counts_nothing() {
        let Some(world) = world("gwchk-c-", None).await else {
            return;
        };
        let counting = CountingStore::default();
        let mut checks = 0;
        for path in ["/v1/things", "/blocked/x", "/ask/x", "/limited/x"] {
            let url = format!("https://{HOST}{path}");
            let request = CheckRequest {
                method: "GET",
                url: &url,
                service_id: None,
            };
            for _ in 0..5 {
                assert_eq!(
                    budget_spent(&counting, &world.org, &world.session.id).await,
                    None
                );
                check_with(
                    &world.engine,
                    &world.session,
                    &request,
                    &counting,
                    context::hooks::usage_meter(),
                )
                .await
                .unwrap();
                checks += 1;
            }
        }
        let counted = counting.counted.lock().unwrap().clone();
        assert_eq!(counting.calls.load(Ordering::SeqCst), checks);
        assert_eq!(counted.len(), checks);
        let budget_key = format!("check-budget:{}:{}:", world.org, world.session.id);
        for key in &counted {
            assert!(key.starts_with(&budget_key), "{key}");
        }

        // The real decision counts: the first is allowed, the second is not.
        let cache = cache::in_memory();
        for _ in 0..20 {
            let answer = ask(&world, "GET", &format!("https://{HOST}/limited/x"))
                .await
                .unwrap();
            assert_eq!(answer.decision, CheckDecision::Allowed);
        }
        let (_, first) = real(&world, "/limited/x", &*cache).await;
        assert!(matches!(first, policy::PolicyDecision::Allow), "{first:?}");
        let (_, second) = real(&world, "/limited/x", &*cache).await;
        assert!(
            matches!(second, policy::PolicyDecision::RateLimited { .. }),
            "{second:?}"
        );
    }

    /// A check reads no value. The stored value here is not a ciphertext,
    /// so a real resolve cannot read it and injects nothing. The check still
    /// names the service: it never tried.
    #[tokio::test]
    async fn check_pg_never_reads_a_value() {
        let Some(world) = world("gwchk-n-", Some("not a ciphertext")).await else {
            return;
        };
        let resolved = world
            .engine
            .resolve_naming(&world.session, HOST, &[])
            .await
            .unwrap();
        assert!(resolved.injection_rules.is_empty());
        assert!(resolved.credential_skipped);

        let answer = ask(&world, "GET", &format!("https://{HOST}/v1/things"))
            .await
            .unwrap();
        assert_eq!(answer.decision, CheckDecision::Allowed);
        assert_eq!(answer.service, Some(ServiceRef::secret(&world.secret)));
    }

    /// No answer carries a stored value, in any field.
    #[tokio::test]
    async fn check_pg_answers_carry_no_value() {
        let Some(world) = world("gwchk-v-", None).await else {
            return;
        };
        // The value is really there: a real resolve injects it.
        let resolved = world
            .engine
            .resolve_naming(&world.session, HOST, &[])
            .await
            .unwrap();
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v1/things".to_string();
        inject::apply_injections(&mut headers, &mut path, &resolved.injection_rules);
        assert_eq!(
            headers.get("x-test-key").and_then(|v| v.to_str().ok()),
            Some(PLANTED)
        );

        for path in ["/v1/things", "/blocked/x", "/ask/x", "/limited/x"] {
            let answer = ask(&world, "GET", &format!("https://{HOST}{path}")).await;
            let shown = format!("{answer:?}");
            assert!(!shown.contains(PLANTED), "{path}: {shown}");
        }
    }

    /// A connection whose host is inside its credential is not decided:
    /// the check says so and never guesses.
    #[tokio::test]
    async fn check_pg_does_not_decide_for_a_host_gated_connection() {
        let prefix = "gwchk-g-";
        let Some(world) = world(prefix, None).await else {
            return;
        };
        let pool = &world.engine.pool;
        let conn = format!("{prefix}conn");
        sqlx::query(
            "INSERT INTO app_connections
               (id, scope, vault_id, provider, status, credentials, updated_at)
             VALUES ($1, 'workspace', $2, 'salesforce', 'connected', 'x', now())",
        )
        .bind(&conn)
        .bind(&world.session.workspace_id)
        .execute(pool)
        .await
        .unwrap();
        lists(
            pool,
            &world.session.id,
            &world.org,
            Listed::AppConnection(&conn),
        )
        .await;
        let rid = format!("{prefix}r-conn");
        let profile = format!("{}-profile", world.session.workspace_id);
        rule(
            pool,
            Rule {
                id: &rid,
                vault: &world.session.workspace_id,
                profile: &profile,
                priority: 60,
                action: "allow",
                require_approval: false,
                rate_limit: None,
                target: ("connection", &[("app_connection_id", &conn)]),
            },
        )
        .await;
        let answer = ask(
            &world,
            "GET",
            &format!("https://{GATED_HOST}/services/data/v60.0/query"),
        )
        .await;
        assert_eq!(answer, Err(CheckFailure::Undecided(NEEDS_THE_CREDENTIAL)));
    }

    /// A service the vault holds and a rule picks, that the session does not
    /// list: the check says no service would be used, and names the one to
    /// ask for. Listed, the same call is allowed with it.
    #[tokio::test]
    async fn check_pg_names_a_service_the_session_does_not_list() {
        const UNLISTED_HOST: &str = "api.unlisted.test";
        let prefix = "gwchk-l-";
        let Some(world) = world(prefix, None).await else {
            return;
        };
        let pool = &world.engine.pool;
        let vault = &world.session.workspace_id;
        let (unlisted, rid) = (format!("{prefix}unlisted"), format!("{prefix}r-unlisted"));
        let value = sealed(&world.engine, &world.org, &unlisted).await;
        secret_on(pool, &unlisted, vault, &value, UNLISTED_HOST).await;
        let profile = vault_profile_id(vault);
        rule(
            pool,
            Rule {
                id: &rid,
                vault,
                profile: &profile,
                priority: 50,
                action: "allow",
                require_approval: false,
                rate_limit: None,
                target: ("secret", &[("secret_id", &unlisted)]),
            },
        )
        .await;
        let url = format!("https://{UNLISTED_HOST}/v1/things");

        let answer = ask(&world, "GET", &url).await.unwrap();
        assert_eq!(answer.decision, CheckDecision::NoService);
        assert_eq!(answer.code.as_deref(), Some("not_in_session"));
        assert_eq!(answer.service, Some(ServiceRef::secret(&unlisted)));
        assert_eq!(
            answer.url,
            Some(crate::links::session(Some(&world.session.id), Some(vault)))
        );
        assert!(
            answer
                .reason
                .contains("A person can add it on the session's page")
                && !answer.reason.contains("onecli"),
            "{}",
            answer.reason
        );
        // The real request agrees: nothing is injected.
        let resolved = world
            .engine
            .resolve_naming(&world.session, UNLISTED_HOST, &[])
            .await
            .expect("the real resolve");
        assert!(resolved.injection_rules.is_empty());

        lists(
            pool,
            &world.session.id,
            &world.org,
            Listed::Secret(&unlisted),
        )
        .await;
        let answer = ask(&world, "GET", &url).await.unwrap();
        assert_eq!(answer.decision, CheckDecision::Allowed);
        assert_eq!(answer.code, None);
        assert_eq!(answer.url, None);
        assert_eq!(answer.service, Some(ServiceRef::secret(&unlisted)));
    }

    /// Two agents, each on a vault of its own, that a rule each gives a
    /// secret of its own.
    /// A check names what the asking agent would use and nothing of the
    /// other's: the other's secret is no service of its answer, and the
    /// other's rule is no rule of it.
    #[tokio::test]
    async fn check_pg_names_nothing_of_another_session_of_the_vault() {
        const OTHER_HOST: &str = "api.other-agent.test";
        let prefix = "gwchk-s-";
        let Some(world) = world(prefix, None).await else {
            return;
        };
        let pool = &world.engine.pool;
        let id = |s: &str| format!("{prefix}{s}");
        let (vault, other_session, other_secret, other_rule) =
            (id("v2"), id("agent-two"), id("secret-two"), id("r-two"));
        // A vault has one profile, and its agents share what the profile's
        // rules give. Sessions with different access are on different vaults.
        let profile = vault_with_session(pool, &world.org, &vault, &other_session).await;
        let value = sealed(&world.engine, &world.org, &other_secret).await;
        secret_on(pool, &other_secret, &vault, &value, OTHER_HOST).await;
        lists(
            pool,
            &other_session,
            &world.org,
            Listed::Secret(&other_secret),
        )
        .await;
        rule(
            pool,
            Rule {
                id: &other_rule,
                vault: &vault,
                profile: &profile,
                priority: 50,
                action: "allow",
                require_approval: false,
                rate_limit: None,
                target: ("secret", &[("secret_id", &other_secret)]),
            },
        )
        .await;
        let other = db::find_session_by_id_in_organization(pool, &world.org, &other_session)
            .await
            .unwrap()
            .expect("the second agent");
        async fn ask_as(
            engine: &PolicyEngine,
            session: &db::SessionRow,
            host: &str,
        ) -> CheckAnswer {
            let url = format!("https://{host}/v1/things");
            let request = CheckRequest {
                method: "GET",
                url: &url,
                service_id: None,
            };
            check(engine, session, &request).await.unwrap()
        }
        let engine = &world.engine;

        // Each agent on its own host: its own secret.
        let own = ask_as(engine, &other, OTHER_HOST).await;
        assert_eq!(own.decision, CheckDecision::Allowed);
        assert_eq!(own.service, Some(ServiceRef::secret(&other_secret)));
        let own = ask_as(engine, &world.session, HOST).await;
        assert_eq!(own.service, Some(ServiceRef::secret(&world.secret)));

        // Each agent on the other's host: no service, and no word of the
        // other's secret or rule.
        for (session, host, foreign) in [
            (
                &world.session,
                OTHER_HOST,
                [other_secret.as_str(), other_rule.as_str()],
            ),
            (&other, HOST, [world.secret.as_str(), "gwchk-s-r-secret"]),
        ] {
            let answer = ask_as(engine, session, host).await;
            assert_eq!(answer.decision, CheckDecision::NoService, "{host}");
            assert_eq!(answer.service, None, "{host}");
            let said = format!("{answer:?}");
            for name in foreign {
                assert!(!said.contains(name), "{host}: {said}");
            }
        }
    }

    /// The count of a session's checks stops at the budget, and another
    /// session's, or the same id in another organization, is not counted
    /// with it.
    #[tokio::test]
    async fn a_session_has_its_own_budget_of_checks() {
        let cache = cache::in_memory();
        for n in 1..=CHECKS_PER_WINDOW {
            assert_eq!(
                budget_spent(&*cache, "o1", "session_1").await,
                None,
                "check {n}"
            );
        }
        let wait = budget_spent(&*cache, "o1", "session_1").await;
        assert!(
            wait.is_some_and(|secs| (1..=CHECK_WINDOW_SECS).contains(&secs)),
            "{wait:?}"
        );
        assert_eq!(budget_spent(&*cache, "o1", "a2").await, None);
        assert_eq!(budget_spent(&*cache, "o2", "session_1").await, None);
    }

    /// The budget of checks is no rule's counter. After more checks than
    /// the budget holds, on the store a rule counts in, a rule that allows
    /// one request a day still lets that one through, and refuses the next.
    #[tokio::test]
    async fn the_budget_of_checks_moves_no_rule_counter() {
        let cache = cache::in_memory();
        for _ in 0..CHECKS_PER_WINDOW + 5 {
            budget_spent(&*cache, "o1", "session_1").await;
        }
        let real = || policy::check_rate_limit("o1", "w1", "r1", "one a day", 1, 86_400, &*cache);
        let first = real().await;
        assert!(first.is_none(), "{first:?}");
        let second = real().await;
        assert!(
            matches!(second, Some(policy::PolicyDecision::RateLimited { .. })),
            "{second:?}"
        );
    }

    /// A rule of the session's vault is named with its id. A rule set above
    /// the vault is named only when it blocks, and never with its id.
    #[test]
    fn a_rule_set_above_the_vault_is_named_only_when_it_blocks() {
        let matched = |scope: &str| {
            Some(policy::MatchedRule {
                logical_id: "logical-1".to_string(),
                name: "a rule".to_string(),
                scope: scope.to_string(),
                always_allow_tool: None,
            })
        };
        let own = Some(CheckRule {
            id: Some("logical-1".to_string()),
            name: "a rule".to_string(),
        });
        assert_eq!(rule_shown(matched("workspace"), false), own);
        assert_eq!(rule_shown(matched("workspace"), true), own);
        assert_eq!(rule_shown(matched("organization"), false), None);
        assert_eq!(
            rule_shown(matched("organization"), true),
            Some(CheckRule {
                id: None,
                name: "a rule".to_string(),
            })
        );
        assert_eq!(rule_shown(None, true), None);
    }

    /// The agent is read by its id inside one organization: another
    /// organization's name with the same session id finds nothing.
    #[tokio::test]
    async fn check_pg_a_session_of_another_organization_is_not_found() {
        let prefix = "gwchk-o-";
        let Some(world) = world(prefix, None).await else {
            return;
        };
        let pool = &world.engine.pool;
        let other = format!("{prefix}other-org");
        org(pool, &other).await;
        let mut found = Vec::new();
        for organization in [world.org.as_str(), other.as_str(), ""] {
            found.push(
                db::find_session_by_id_in_organization(pool, organization, &world.session.id)
                    .await
                    .unwrap()
                    .map(|session| session.id),
            );
        }
        assert_eq!(found, [Some(world.session.id.clone()), None, None]);
    }
}
