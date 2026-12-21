//! The live enforce seam: decide a request against the published `policy_rules`
//! with the first-match engine, producing the `policy::PolicyDecision` the
//! forward/websocket act-path understands.
//!
//! HIGH PERFORMANCE: the rules are loaded ONCE at connection resolution
//! (`load_connect_v2`, cached ~60s with the rest of the connect state), so the
//! per-request decision path **never touches the DB** — it only decodes the
//! already-resolved rows and evaluates.
//!
//! When the gateway cannot decide, it refuses. A resolution-time load error
//! refuses the CONNECT (it never reaches here), a rule row that fails to parse
//! is a load error, and a request with no organization, workspace or session id
//! blocks. An empty rule set means "no rules published" and decides `Allow`:
//! the vault's service permissions are enforced before these rules, so no rule
//! never means every service open.

use anyhow::Context;
use sqlx::PgPool;

use super::loaders::{find_direct_user_principals, find_published_policy_rules_v2_by_org};
use cache::CacheStore;
use common::util::strip_port;
use context::ProxyContext;
use db::{
    find_connection_providers, find_published_policy_rules_v2_by_workspace, ConnectionProviders,
    PolicyRuleV2Row, PolicyV2Rules, PrincipalSet, SecretHosts,
};
use inject::secret_inject::find_secret_hosts;
use policy::{check_rate_limit, ConditionBody, MatchedRule, PolicyDecision};

use super::assemble::assemble_v2;
use super::evaluate::{always_allow_tool_of, carried_service_rule, evaluate_outcome, Outcome};
use super::secret_reads::secret_read;
use super::types::{Action, NewRule, PolicyRequest, RateWindow, Scope};

/// Whether any loaded v2 rule needs THIS request's body to evaluate - the
/// caller must buffer it. Two triggers:
/// - a rule carries a `body contains` condition on a target that can match
///   this request's host (without the body a restrictive rule would decide on
///   nothing; with #999's fail-closed truncation it would over-block instead);
/// - a rule's app/connection target names a body-discriminated tool
///   (`graphqlOps`, or `lfsOps` on a Git LFS batch request) whose host
///   surface covers this request (without the body the classifiers
///   fail-close every request to "mutation" or "upload", so an allow on the
///   query or clone tool would stop matching and break allowed queries and
///   downloads - deny stays safe, usability does not).
///
/// HOST-NARROWED (#999): the pre-#999 form armed on ANY body-needing rule for
/// EVERY request through the workspace, which dragged large-bodied
/// LLM/telemetry traffic into the (then 16 KB) buffer for rules that could
/// never match those hosts. The predicate is a deliberate SUPERSET of the
/// engine's own matching on the host axis (path/method/identity are ignored):
/// over-buffering costs memory, under-buffering would decide restrictive
/// rules without a body — when in doubt, buffer.
///
/// `source="equipment"` rows are skipped to mirror `assemble_v2`, which drops
/// them from the block/allow engine — they can never match, so they must not
/// force buffering either. Vacuously false when no such v2 rule exists.
pub fn needs_body_buffer(v2: &PolicyV2Rules, policy_host: &str, path: &str) -> bool {
    let host = strip_port(policy_host);
    v2.org
        .iter()
        .chain(v2.workspace.iter())
        .filter(|r| !r.is_injection_only())
        .any(|r| {
            let has_conditions = r
                .conditions
                .as_ref()
                .and_then(serde_json::Value::as_array)
                .is_some_and(|arr| !arr.is_empty());
            r.targets.0.iter().any(|t| match t.kind.as_str() {
                // Conditions gate a network target through `matches_request`,
                // so the body is needed only when the target's host pattern
                // covers this host. A missing pattern matches nothing.
                "network" => {
                    has_conditions
                        && t.host_pattern
                            .as_deref()
                            .is_some_and(|p| common::util::host_matches(host, p))
                }
                "app" | "connection" => {
                    // The provider is direct on `kind=app` targets; a
                    // `kind=connection` target carries only the
                    // connection id - resolve it through the loaded provider map
                    // (the same lookup `assemble_v2` uses). Unresolvable → no
                    // buffer, matching the target's own fail-closed inertness.
                    let provider = t.app_provider.as_deref().or_else(|| {
                        t.app_connection_id
                            .as_ref()
                            .and_then(|id| v2.connection_providers.by_id.get(id))
                            .map(String::as_str)
                    });
                    provider.is_some_and(|provider| {
                        super::catalog::any_body_discriminated_for_host(
                            provider,
                            &t.app_tools,
                            host,
                            path,
                        ) || (has_conditions
                            // The whole-app arm (empty tools) is host-only and
                            // ignores conditions entirely (the `Target::Secret`
                            // mirror), so only a TOOL-SCOPED target routes the
                            // rule's conditions to the matcher.
                            && !t.app_tools.is_empty()
                            && super::catalog::app_target_could_match_host(
                                provider,
                                &t.app_tools,
                                host,
                                path,
                            ))
                    })
                }
                // A `secret` target matches host-only and never consults
                // conditions; unknown kinds decode to `Unresolved` (inert).
                _ => false,
            })
        })
}

/// Load the published new-model rules for a connection's org + workspace at
/// resolution time — cached with `ConnectResponse`, off the per-request hot path.
/// Resolution is all-or-nothing: any failed sub-query PROPAGATES, so the caller
/// refuses the CONNECT rather than caching a policy-free state (which would both
/// allow every request and leave a selective session with no credentials) for the
/// ~60s cache cycle. A partially-resolved policy is never enforced.
///
/// When some loaded rule targets a directory identity (user/group), the
/// workspace's principal set is resolved here too (one extra query, cached with
/// the rules) so the engine can match it DB-free per request; the common
/// profile-only case skips it.
pub async fn load_connect_v2(
    pool: &PgPool,
    org_id: &str,
    workspace_id: &str,
    profile_id: Option<&str>,
) -> anyhow::Result<PolicyV2Rules> {
    let org = find_published_policy_rules_v2_by_org(pool, org_id)
        .await
        .context("policy v2: org load failed at resolution")?;
    let workspace = find_published_policy_rules_v2_by_workspace(pool, workspace_id)
        .await
        .context("policy v2: workspace load failed at resolution")?;
    // A row the engine could only read in part is a load error too: the
    // CONNECT is refused, never enforced on a partly read policy.
    super::assemble::check_rows(&org)?;
    super::assemble::check_rows(&workspace)?;
    // Resolve the workspace's principal set ONLY when a loaded rule targets a
    // directory identity: the common profile-only case skips the query, keeping
    // connection resolution light.
    let identity = context::hooks::identity();
    let principals = if has_directory_identity(&org, &workspace, identity.resolves_groups()) {
        // Rules naming a user always resolve the users the workspace names
        // directly. A build whose identity hook resolves more (groups, and
        // the users they bring in) answers instead; without one, group-bound
        // rules never match and nothing is inherited through a group.
        match identity.principals(pool, workspace_id, org_id).await {
            Some(set) => set.context("policy v2: principal-set resolution failed at resolution")?,
            None => {
                let user_ids = find_direct_user_principals(pool, workspace_id, org_id)
                    .await
                    .context("policy v2: principal-set resolution failed at resolution")?;
                PrincipalSet {
                    user_ids,
                    group_ids: Vec::new(),
                }
            }
        }
    } else {
        PrincipalSet::default()
    };
    // Resolve the org+workspace custom secrets' host patterns ONLY when a loaded rule
    // has a secret target — the common network/app case skips the query.
    let secret_hosts = if has_secret_target(&org, &workspace) {
        find_secret_hosts(pool, org_id, workspace_id)
            .await
            .context("policy v2: secret-host resolution failed at resolution")?
    } else {
        SecretHosts::default()
    };
    // Resolve the org+workspace connections' providers ONLY when a loaded rule has a
    // connection target — same lazy skip as the secret-hosts arm above.
    let connection_providers = if has_connection_target(&org, &workspace) {
        find_connection_providers(pool, org_id, workspace_id)
            .await
            .context("policy v2: connection-provider resolution failed at resolution")?
    } else {
        ConnectionProviders::default()
    };
    Ok(PolicyV2Rules {
        org,
        workspace,
        principals,
        profile_id: profile_id.map(str::to_string),
        secret_hosts,
        connection_providers,
    })
}

/// Whether any loaded rule carries a directory identity the deployment can
/// actually match — the signal that the principal set must be resolved.
/// Profile and "any" (empty-identity) rules never need it. Group
/// identities count only when `groups` (the identity hook resolves them), so
/// without it a rule set whose only directory arm is groups skips the
/// principal query entirely.
fn has_directory_identity(
    org: &[PolicyRuleV2Row],
    workspace: &[PolicyRuleV2Row],
    groups: bool,
) -> bool {
    org.iter().chain(workspace.iter()).any(|r| {
        r.identities
            .0
            .iter()
            .any(|i| i.user_id.is_some() || (groups && i.group_id.is_some()))
    })
}

/// Whether any loaded (non-equipment) rule has a `secret` target — the signal to
/// resolve the org+workspace secret hosts at connect. `source="equipment"` rows are
/// dropped from the block/allow engine (`assemble_v2`), so their secret targets
/// never need a host for a decision; only a `custom`/`app_permission`/`blocklist`
/// rule with a secret target does. The common network/app-only case skips the query.
fn has_secret_target(org: &[PolicyRuleV2Row], workspace: &[PolicyRuleV2Row]) -> bool {
    org.iter()
        .chain(workspace.iter())
        .filter(|r| !r.is_injection_only())
        .any(|r| r.targets.0.iter().any(|t| t.kind == "secret"))
}

/// Whether any loaded (non-equipment) rule has a `connection` target — the signal
/// to resolve the org+workspace connection providers at connect. Equipment rows are
/// the COMMON carrier of connection targets (per-connection injection) and are
/// dropped from the block/allow engine (`assemble_v2`), so they must not trigger
/// the lookup; only a custom rule's connection target needs a provider to decide.
fn has_connection_target(org: &[PolicyRuleV2Row], workspace: &[PolicyRuleV2Row]) -> bool {
    org.iter()
        .chain(workspace.iter())
        .filter(|r| !r.is_injection_only())
        .any(|r| r.targets.0.iter().any(|t| t.kind == "connection"))
}

/// Map the winning rule to a `PolicyDecision`, running the rate counter for a
/// rate-limit match (keyed on `logical_id`, stable across republishes).
async fn decision_for_rule(
    rule: &NewRule,
    org_id: &str,
    workspace_id: &str,
    cache: &dyn CacheStore,
) -> PolicyDecision {
    if rule.action == Action::Block {
        return PolicyDecision::Blocked {
            rule_name: rule.name.clone(),
        };
    }
    if rule.require_approval {
        return PolicyDecision::ManualApproval {
            rule_id: rule.id.clone(),
        };
    }
    if let (Some(limit), Some(window)) = (rule.rate_limit, rule.rate_limit_window) {
        let window_secs = match window {
            RateWindow::Minute => 60,
            RateWindow::Hour => 3600,
            RateWindow::Day => 86400,
        };
        if let Some(decision) = check_rate_limit(
            org_id,
            workspace_id,
            &rule.logical_id,
            &rule.name,
            limit,
            window_secs,
            cache,
        )
        .await
        {
            return decision;
        }
    }
    PolicyDecision::Allow
}

/// Decide via the first-match engine over the already-resolved v2 rules. No DB
/// access — the rules were loaded at resolution. `host` is the original
/// (pre-rewrite) rule-match host, stripped here as defense-in-depth. The decision
/// comes back WITH the matched rule (rule- or default-decided; `None` for a plain
/// allow) so telemetry can attribute it.
///
/// A request that returns a secret ([`secret_read`]) needs approval whenever
/// the rules would let it through: no rule holds it, so it names none
/// (an empty `rule_id`, no matched rule). A block still blocks, a rule that
/// asks keeps its own approval, and a rate limit is never counted for it.
#[allow(clippy::too_many_arguments)]
pub async fn evaluate(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    body: ConditionBody<'_>,
    has_injections: bool,
    is_llm_host: bool,
    winning_connection_id: Option<&str>,
    injected_secret_ids: &[String],
    cache: &dyn CacheStore,
    v2: &PolicyV2Rules,
) -> (PolicyDecision, Option<MatchedRule>) {
    // The full identity is resolved at connect (before this runs), so a
    // missing part should never happen. When it does, no policy can be
    // scoped, and a request the gateway cannot decide is refused. A load error
    // never reaches here (it refuses the CONNECT), so an empty `v2` means no
    // rules are published, which `evaluate_outcome` decides `Allow`.
    // The session id is required and not used: a rate counter is the
    // vault's, shared by its sessions.
    let Some((org_id, workspace_id, _)) = full_identity(proxy_ctx) else {
        return (PolicyDecision::BlockedByDefaultPolicy, None);
    };
    let (rules, request) = policy_input(
        host,
        method,
        path,
        has_injections,
        is_llm_host,
        winning_connection_id,
        injected_secret_ids,
        v2,
    );

    let matched_of = |rule: &NewRule| MatchedRule {
        logical_id: rule.logical_id.clone(),
        name: rule.name.clone(),
        scope: match rule.scope {
            Scope::Organization => "organization".to_string(),
            Scope::Workspace => "workspace".to_string(),
        },
        // The tool a held request's card can flip to allowed: resolved
        // here, where the winning rule and the request are both in hand.
        always_allow_tool: always_allow_tool_of(rule, &request, body),
    };
    let returns_secret = secret_read(host, path, has_injections).is_some();
    let held_for_secret = || {
        (
            PolicyDecision::ManualApproval {
                rule_id: String::new(),
            },
            None,
        )
    };
    match evaluate_outcome(&rules, &request, body) {
        Outcome::Rule(rule)
            if returns_secret && rule.action == Action::Allow && !rule.require_approval =>
        {
            held_for_secret()
        }
        Outcome::Allow if returns_secret => held_for_secret(),
        Outcome::Rule(rule) => (
            decision_for_rule(rule, org_id, workspace_id, cache).await,
            Some(matched_of(rule)),
        ),
        Outcome::DenyDefault(default_rule) => (
            PolicyDecision::BlockedByDefaultPolicy,
            default_rule.map(matched_of),
        ),
        Outcome::Allow => (PolicyDecision::Allow, None),
    }
}

/// Would the agent's own rules PLAINLY allow this request (no approval, no
/// rate limit, no block, no deny-default)? For a gateway-internal read made on
/// the agent's behalf (e.g. resolving a record id to a name for an approval
/// card): the gateway may only read what the agent could read itself.
///
/// Side-effect free: a rate-limited allow is answered `false` WITHOUT touching
/// its counter (so the probe never spends the agent's budget), and anything but
/// an unconditional allow is `false` (fail closed), a request that returns a
/// secret included ([`secret_read`]). Bodyless: the probe is a GET, so a rule
/// whose conditions need a body resolves by its own polarity.
#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn would_allow(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    has_injections: bool,
    is_llm_host: bool,
    winning_connection_id: Option<&str>,
    injected_secret_ids: &[String],
    v2: &PolicyV2Rules,
) -> bool {
    let Some(_) = full_identity(proxy_ctx) else {
        return false;
    };
    if secret_read(host, path, has_injections).is_some() {
        return false;
    }
    let (rules, request) = policy_input(
        host,
        method,
        path,
        has_injections,
        is_llm_host,
        winning_connection_id,
        injected_secret_ids,
        v2,
    );
    match evaluate_outcome(&rules, &request, ConditionBody::None) {
        Outcome::Rule(rule) => plain_allow(rule),
        Outcome::DenyDefault(_) => false,
        Outcome::Allow => true,
    }
}

/// What the permission of the services a request carries says of sending it
/// again with them ([`carried_services_permission`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CarriedPermission {
    /// A plain allow, or no permission row: it goes, asking nobody.
    Allow,
    /// A person approves each call: it does not go now, and a new request
    /// with these services is held for that approval.
    Ask,
    /// It does not go: never, or a count this send may not take.
    Refuse,
}

/// May a request the rules already let out go out again with other
/// credentials, asking nobody? For `llm_chain`'s move to the next key.
///
/// Every rule that does not turn on which credential a request carries
/// decided this request already, and it went out: allowed, counted once,
/// or approved by a person. A new credential changes only the permission of
/// the services it carries, so only those are read, on the same body: their
/// strictest decides. A service with no permission row was put in the
/// session by the other rules, which let the request out. Side-effect free.
#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn carried_services_permission(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    is_llm_host: bool,
    winning_connection_id: Option<&str>,
    injected_secret_ids: &[String],
    v2: &PolicyV2Rules,
    body: ConditionBody<'_>,
) -> CarriedPermission {
    let Some(_) = full_identity(proxy_ctx) else {
        return CarriedPermission::Refuse;
    };
    let (rules, request) = policy_input(
        host,
        method,
        path,
        !injected_secret_ids.is_empty(),
        is_llm_host,
        winning_connection_id,
        injected_secret_ids,
        v2,
    );
    match carried_service_rule(&rules, &request, body) {
        None => CarriedPermission::Allow,
        Some(rule) if plain_allow(rule) => CarriedPermission::Allow,
        Some(rule)
            if rule.action == Action::Allow
                && rule.require_approval
                && rule.rate_limit.is_none() =>
        {
            CarriedPermission::Ask
        }
        Some(_) => CarriedPermission::Refuse,
    }
}

/// An allow with no question and no count.
fn plain_allow(rule: &NewRule) -> bool {
    rule.action == Action::Allow && !rule.require_approval && rule.rate_limit.is_none()
}

/// What the rules would decide for a request, when nothing is counted,
/// held or sent. See [`preview`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreviewDecision {
    /// The rules let it through.
    Allow,
    /// The rules let it through under a rate limit. Whether the limit is
    /// already used up is not known here: the counter is never read.
    AllowWithinLimit {
        rule_name: String,
        limit: u64,
        window: &'static str,
    },
    /// A block rule refuses it.
    Blocked { rule_name: String },
    /// No allow rule matched where one is required.
    BlockedByDefault,
    /// A person must approve it. `rule_id` is empty when no rule holds it
    /// and the request is one that returns a secret ([`secret_read`]).
    NeedsApproval { rule_id: String },
}

/// The decision [`evaluate`] would reach, with no side effect: it takes no
/// cache, so it cannot touch a rate counter, and it is not `async`. For a
/// question asked on the agent's behalf that must not spend the agent's
/// budget.
///
/// It reads the same rules and builds the same request as [`evaluate`]
/// (the same two private steps: the policy input, then the first-match
/// outcome). Two things it cannot know:
/// - whether a rate limit is used up, so a rate-limited allow is
///   [`PreviewDecision::AllowWithinLimit`], never a refusal;
/// - the request's body, so a rule whose conditions need one resolves by
///   its own polarity, as in [`would_allow`]. A caller that holds the body
///   passes it to [`preview_with_body`].
#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn preview(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    has_injections: bool,
    is_llm_host: bool,
    winning_connection_id: Option<&str>,
    injected_secret_ids: &[String],
    v2: &PolicyV2Rules,
) -> (PreviewDecision, Option<MatchedRule>) {
    preview_with_body(
        proxy_ctx,
        host,
        method,
        path,
        ConditionBody::None,
        has_injections,
        is_llm_host,
        winning_connection_id,
        injected_secret_ids,
        v2,
    )
}

/// [`preview`] of a request whose body the caller holds, as [`evaluate`]
/// saw it. A rule that reads the body (its conditions, a GraphQL tool, a
/// Git LFS tool) then decides as it did for the request itself. An
/// approved request is decided again this way at its release, so an LFS
/// download held by "Git clone" is still a download there, not the upload
/// an unread body classifies as.
#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn preview_with_body(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    body: ConditionBody<'_>,
    has_injections: bool,
    is_llm_host: bool,
    winning_connection_id: Option<&str>,
    injected_secret_ids: &[String],
    v2: &PolicyV2Rules,
) -> (PreviewDecision, Option<MatchedRule>) {
    let Some(_) = full_identity(proxy_ctx) else {
        return (PreviewDecision::BlockedByDefault, None);
    };
    let (rules, request) = policy_input(
        host,
        method,
        path,
        has_injections,
        is_llm_host,
        winning_connection_id,
        injected_secret_ids,
        v2,
    );
    let matched_of = |rule: &NewRule| MatchedRule {
        logical_id: rule.logical_id.clone(),
        name: rule.name.clone(),
        scope: match rule.scope {
            Scope::Organization => "organization".to_string(),
            Scope::Workspace => "workspace".to_string(),
        },
        always_allow_tool: always_allow_tool_of(rule, &request, body),
    };
    let returns_secret = secret_read(host, path, has_injections).is_some();
    let held_for_secret = || {
        (
            PreviewDecision::NeedsApproval {
                rule_id: String::new(),
            },
            None,
        )
    };
    match evaluate_outcome(&rules, &request, body) {
        Outcome::Rule(rule)
            if returns_secret && rule.action == Action::Allow && !rule.require_approval =>
        {
            held_for_secret()
        }
        Outcome::Allow if returns_secret => held_for_secret(),
        Outcome::Rule(rule) => (preview_of_rule(rule), Some(matched_of(rule))),
        Outcome::DenyDefault(default_rule) => (
            PreviewDecision::BlockedByDefault,
            default_rule.map(matched_of),
        ),
        Outcome::Allow => (PreviewDecision::Allow, None),
    }
}

/// [`decision_for_rule`] with the rate counter left alone.
fn preview_of_rule(rule: &NewRule) -> PreviewDecision {
    if rule.action == Action::Block {
        return PreviewDecision::Blocked {
            rule_name: rule.name.clone(),
        };
    }
    if rule.require_approval {
        return PreviewDecision::NeedsApproval {
            rule_id: rule.id.clone(),
        };
    }
    if let (Some(limit), Some(window)) = (rule.rate_limit, rule.rate_limit_window) {
        return PreviewDecision::AllowWithinLimit {
            rule_name: rule.name.clone(),
            limit,
            window: match window {
                RateWindow::Minute => "minute",
                RateWindow::Hour => "hour",
                RateWindow::Day => "day",
            },
        };
    }
    PreviewDecision::Allow
}

/// The organization, workspace and session ids a decision is scoped by, or
/// `None` after one warn line naming each missing part (names only, no ids
/// or tokens). Shared by [`evaluate`] and [`would_allow`], which both refuse.
fn full_identity(proxy_ctx: &ProxyContext) -> Option<(&str, &str, &str)> {
    let org = proxy_ctx.organization_id.as_deref();
    let workspace = proxy_ctx.workspace_id.as_deref();
    let session = proxy_ctx.session_id.as_deref();
    if let (Some(o), Some(w), Some(s)) = (org, workspace, session) {
        return Some((o, w, s));
    }
    let missing: Vec<&str> = [
        ("organization", org.is_none()),
        ("workspace", workspace.is_none()),
        ("session", session.is_none()),
    ]
    .into_iter()
    .filter_map(|(name, absent)| absent.then_some(name))
    .collect();
    tracing::warn!(
        missing = %missing.join(","),
        "policy: request has no full identity, refusing"
    );
    None
}

/// The rule set and request the first-match engine decides over, shared by
/// [`evaluate`] and [`would_allow`] so the probe can never judge a different
/// request than the real decision would.
#[allow(clippy::too_many_arguments)]
fn policy_input(
    host: &str,
    method: &str,
    path: &str,
    has_injections: bool,
    is_llm_host: bool,
    winning_connection_id: Option<&str>,
    injected_secret_ids: &[String],
    v2: &PolicyV2Rules,
) -> (Vec<NewRule>, PolicyRequest) {
    let rules = assemble_v2(
        &v2.org,
        &v2.workspace,
        &v2.secret_hosts,
        &v2.connection_providers,
    );
    let request = PolicyRequest {
        host: strip_port(host).to_string(),
        path: path.to_string(),
        method: method.to_string(),
        user_ids: v2.principals.user_ids.clone(),
        group_ids: v2.principals.group_ids.clone(),
        has_injections,
        is_llm_host,
        winning_connection_id: winning_connection_id.map(str::to_string),
        profile_id: v2.profile_id.clone(),
        injected_secret_ids: injected_secret_ids.to_vec(),
    };
    (rules, request)
}

#[cfg(test)]
mod entitlement_tests {
    use super::*;
    use serde_json::json;
    use sqlx::types::Json;

    fn row(identities: serde_json::Value) -> PolicyRuleV2Row {
        PolicyRuleV2Row {
            id: "r1".to_string(),
            logical_id: "lr1".to_string(),
            name: "rule".to_string(),
            source: "custom".to_string(),
            priority: 3,
            is_default: false,
            action: "block".to_string(),
            rate_limit: None,
            rate_limit_window: None,
            require_approval: false,
            conditions: None,
            identities: Json(serde_json::from_value(identities).unwrap_or_default()),
            targets: Json(Vec::new()),
        }
    }

    // Which identity mixes require the principal-set query. Without group
    // resolution, a rule set whose only directory arm is GROUPS must skip the
    // query entirely; USER identities keep it.
    #[test]
    fn principal_query_signal_follows_group_resolution() {
        let no_directory = [row(json!([{ "userId": null, "groupId": null }]))];
        let user = [row(json!([{ "userId": "u1", "groupId": null }]))];
        let group = [row(json!([{ "userId": null, "groupId": "g1" }]))];

        for groups in [true, false] {
            assert!(!has_directory_identity(&no_directory, &[], groups));
            assert!(has_directory_identity(&user, &[], groups));
            assert!(has_directory_identity(&[], &user, groups));
        }
        assert!(has_directory_identity(&group, &[], true));
        assert!(!has_directory_identity(&group, &[], false));
        assert!(!has_directory_identity(&[], &group, false));
    }
}

#[cfg(test)]
mod body_buffer_tests {
    use super::*;
    use db::{ConnectionProviders, PolicyRuleV2Row, PolicyTargetRow};
    use sqlx::types::Json;

    fn rule_with(
        conditions: Option<serde_json::Value>,
        targets: Vec<PolicyTargetRow>,
    ) -> PolicyRuleV2Row {
        PolicyRuleV2Row {
            id: "r1".to_string(),
            logical_id: "lr1".to_string(),
            name: "rule".to_string(),
            source: "permission".to_string(),
            priority: 1,
            is_default: false,
            action: "allow".to_string(),
            rate_limit: None,
            rate_limit_window: None,
            require_approval: false,
            conditions,
            identities: Json(Vec::new()),
            targets: Json(targets),
        }
    }

    fn target(kind: &str) -> PolicyTargetRow {
        PolicyTargetRow {
            kind: kind.to_string(),
            app_provider: None,
            app_tools: Vec::new(),
            app_connection_scope: None,
            app_connection_id: None,
            secret_id: None,
            secret_scope: None,
            host_pattern: None,
            path_pattern: None,
            method: None,
        }
    }

    fn rules_of(workspace: Vec<PolicyRuleV2Row>) -> PolicyV2Rules {
        PolicyV2Rules {
            workspace,
            ..Default::default()
        }
    }

    // The buffer must arm for every rule shape that needs the body: a body
    // condition, a graphql-discriminated `app` target, and a permission stack's
    // `connection` target (provider resolved via the loaded map) - and must
    // NOT arm for non-graphql tools, unresolvable connections, or (#999)
    // requests on hosts none of the body-needing rules could match, keeping
    // the common path zero-overhead and large-bodied unrelated traffic
    // (LLM/telemetry/uploads) out of the buffer.
    #[test]
    fn body_buffer_arms_for_conditions_and_graphql_tools_only() {
        // No rules → no buffer.
        assert!(!needs_body_buffer(
            &rules_of(Vec::new()),
            "api.example.com",
            "/x"
        ));

        // A body condition on a network target arms it for the target's host…
        let mut net = target("network");
        net.host_pattern = Some("api.example.com".to_string());
        let conditioned = rule_with(
            Some(serde_json::json!([
                { "target": "body", "operator": "contains", "value": "x" }
            ])),
            vec![net],
        );
        let conditioned_rules = rules_of(vec![conditioned]);
        assert!(needs_body_buffer(
            &conditioned_rules,
            "api.example.com",
            "/x"
        ));
        // …including through a port (the caller passes the policy host raw)…
        assert!(needs_body_buffer(
            &conditioned_rules,
            "api.example.com:443",
            "/x"
        ));
        // …but NOT for a host the rule can never match (#999): an unrelated
        // large-bodied request must not be dragged into the buffer.
        assert!(!needs_body_buffer(
            &conditioned_rules,
            "api.anthropic.com",
            "/v1/messages"
        ));

        // A wildcard network pattern covers every host — always buffered.
        let mut wild = target("network");
        wild.host_pattern = Some("*".to_string());
        let wild_rule = rule_with(
            Some(serde_json::json!([
                { "target": "body", "operator": "contains", "value": "x" }
            ])),
            vec![wild],
        );
        assert!(needs_body_buffer(
            &rules_of(vec![wild_rule]),
            "api.anthropic.com",
            "/v1/messages"
        ));

        // A condition-less network target never needs the body.
        let mut plain = target("network");
        plain.host_pattern = Some("api.example.com".to_string());
        assert!(!needs_body_buffer(
            &rules_of(vec![rule_with(None, vec![plain])]),
            "api.example.com",
            "/x"
        ));

        // An `app` target naming a graphql-discriminated tool arms it on the
        // tool's host; a non-graphql tool of the same provider does not, and
        // neither does a foreign host.
        let mut graphql_app = target("app");
        graphql_app.app_provider = Some("github".to_string());
        graphql_app.app_tools = vec!["graphql_query".to_string()];
        let graphql_rules = rules_of(vec![rule_with(None, vec![graphql_app])]);
        assert!(needs_body_buffer(
            &graphql_rules,
            "api.github.com",
            "/graphql"
        ));
        assert!(!needs_body_buffer(
            &graphql_rules,
            "api.anthropic.com",
            "/v1/messages"
        ));

        let mut rest_app = target("app");
        rest_app.app_provider = Some("github".to_string());
        rest_app.app_tools = vec!["create_issue".to_string()];
        assert!(!needs_body_buffer(
            &rules_of(vec![rule_with(None, vec![rest_app])]),
            "api.github.com",
            "/graphql"
        ));

        // A permission stack's `connection` target resolves its provider through
        // the loaded map (the shape `setConnectionGrant` writes).
        let mut conn = target("connection");
        conn.app_connection_id = Some("conn-1".to_string());
        conn.app_tools = vec!["graphql_mutation".to_string()];
        let mut v2 = rules_of(vec![rule_with(None, vec![conn])]);
        assert!(
            !needs_body_buffer(&v2, "api.github.com", "/graphql"),
            "unresolvable connection id must not arm the buffer"
        );
        v2.connection_providers = ConnectionProviders {
            by_id: [("conn-1".to_string(), "github".to_string())]
                .into_iter()
                .collect(),
        };
        assert!(needs_body_buffer(&v2, "api.github.com", "/graphql"));
        assert!(!needs_body_buffer(&v2, "api.anthropic.com", "/v1/messages"));
    }

    #[test]
    fn body_buffer_ignores_equipment_rows_and_condition_only_shapes() {
        // `source="equipment"` rows are dropped by `assemble_v2` and can never
        // match — they must not force buffering either (#999).
        let mut net = target("network");
        net.host_pattern = Some("api.example.com".to_string());
        let mut equipment = rule_with(
            Some(serde_json::json!([
                { "target": "body", "operator": "contains", "value": "x" }
            ])),
            vec![net],
        );
        equipment.source = "equipment".to_string();
        assert!(!needs_body_buffer(
            &rules_of(vec![equipment]),
            "api.example.com",
            "/x"
        ));

        // A conditioned rule with NO matchable target buffers nothing: empty
        // targets match nothing in the engine (fail-closed), and a `secret`
        // target is host-only (conditions are never consulted).
        let conditions = Some(serde_json::json!([
            { "target": "body", "operator": "contains", "value": "x" }
        ]));
        assert!(!needs_body_buffer(
            &rules_of(vec![rule_with(conditions.clone(), Vec::new())]),
            "api.example.com",
            "/x"
        ));
        assert!(!needs_body_buffer(
            &rules_of(vec![rule_with(conditions.clone(), vec![target("secret")])]),
            "api.example.com",
            "/x"
        ));

        // A conditioned WHOLE-APP target (empty tools) is host-only too — the
        // conditions never gate it, so no buffer.
        let mut whole_app = target("app");
        whole_app.app_provider = Some("github".to_string());
        assert!(!needs_body_buffer(
            &rules_of(vec![rule_with(conditions, vec![whole_app])]),
            "api.github.com",
            "/repos/o/r"
        ));

        // But a conditioned TOOL-SCOPED app target arms it on the tool's host,
        // even for a non-graphql tool (the conditions ride the variant rules).
        let mut tool_app = target("app");
        tool_app.app_provider = Some("github".to_string());
        tool_app.app_tools = vec!["create_issue".to_string()];
        let tool_rules = rules_of(vec![rule_with(
            Some(serde_json::json!([
                { "target": "body", "operator": "contains", "value": "x" }
            ])),
            vec![tool_app],
        )]);
        assert!(needs_body_buffer(
            &tool_rules,
            "api.github.com",
            "/repos/o/r"
        ));
        assert!(!needs_body_buffer(
            &tool_rules,
            "api.anthropic.com",
            "/v1/messages"
        ));
    }
}

#[cfg(test)]
mod would_allow_tests {
    use super::*;
    use db::{PolicyIdentityRow, PolicyRuleV2Row, PolicyTargetRow};
    use sqlx::types::Json;

    const HOST: &str = "acme.my.salesforce.com";
    const QUERY: &str = "/services/data/v60.0/query?q=SELECT+Id%2C+Name+FROM+Account";

    fn ctx() -> ProxyContext {
        ProxyContext {
            workspace_id: Some("w1".into()),
            organization_id: Some("o1".into()),
            session_id: Some("s1".into()),
            session_name: None,
            session_token: "not-a-onecli-token".into(),
            unclaimed_until_ms: None,
        }
    }

    fn network_rule(
        name: &str,
        action: &str,
        require_approval: bool,
        rate_limit: Option<i32>,
        is_default: bool,
    ) -> PolicyRuleV2Row {
        PolicyRuleV2Row {
            id: name.into(),
            logical_id: name.into(),
            name: name.into(),
            source: "custom".into(),
            priority: 1,
            is_default,
            action: action.into(),
            rate_limit,
            rate_limit_window: rate_limit.map(|_| "minute".to_string()),
            require_approval,
            conditions: None,
            identities: Json(vec![PolicyIdentityRow {
                user_id: None,
                group_id: None,
                profile_id: Some("p1".into()),
            }]),
            targets: Json(if is_default {
                Vec::new()
            } else {
                vec![PolicyTargetRow {
                    kind: "network".into(),
                    app_provider: None,
                    app_tools: Vec::new(),
                    app_connection_scope: None,
                    app_connection_id: None,
                    secret_id: None,
                    secret_scope: None,
                    host_pattern: Some(HOST.into()),
                    path_pattern: Some("/services/data/v*/query*".into()),
                    method: Some("GET".into()),
                }]
            }),
        }
    }

    fn probe(workspace: Vec<PolicyRuleV2Row>) -> bool {
        let v2 = PolicyV2Rules {
            workspace,
            profile_id: Some("p1".into()),
            ..Default::default()
        };
        would_allow(&ctx(), HOST, "GET", QUERY, true, false, None, &[], &v2)
    }

    #[test]
    fn only_a_plain_allow_permits_the_internal_read() {
        assert!(probe(vec![network_rule(
            "allow", "allow", false, None, false
        )]));
        assert!(!probe(vec![network_rule(
            "ask", "allow", true, None, false
        )]));
        assert!(!probe(vec![network_rule(
            "rate",
            "allow",
            false,
            Some(5),
            false
        )]));
        assert!(!probe(vec![network_rule(
            "block", "block", false, None, false
        )]));
        assert!(!probe(vec![network_rule(
            "deny", "block", false, None, true
        )]));
    }

    #[test]
    fn a_context_without_identity_never_reads() {
        let mut c = ctx();
        c.session_id = None;
        let v2 = PolicyV2Rules {
            workspace: vec![network_rule("allow", "allow", false, None, false)],
            ..Default::default()
        };
        assert!(!would_allow(
            &c,
            HOST,
            "GET",
            QUERY,
            true,
            false,
            None,
            &[],
            &v2
        ));
    }
}

#[cfg(test)]
mod carried_services_tests {
    use super::*;
    use db::{PolicyIdentityRow, PolicyRuleV2Row, PolicyTargetRow, SecretHosts};
    use sqlx::types::Json;

    const LLM: &str = "api.anthropic.com";
    const MESSAGES: &str = "/v1/messages";

    fn ctx() -> ProxyContext {
        ProxyContext {
            workspace_id: Some("w1".into()),
            organization_id: Some("o1".into()),
            session_id: Some("s1".into()),
            session_name: None,
            session_token: "not-a-onecli-token".into(),
            unclaimed_until_ms: None,
        }
    }

    fn row(id: &str, source: &str, action: &str, target: PolicyTargetRow) -> PolicyRuleV2Row {
        PolicyRuleV2Row {
            id: id.into(),
            logical_id: id.into(),
            name: id.into(),
            source: source.into(),
            priority: 1,
            is_default: false,
            action: action.into(),
            rate_limit: None,
            rate_limit_window: None,
            require_approval: false,
            conditions: None,
            identities: Json(vec![PolicyIdentityRow {
                user_id: None,
                group_id: None,
                profile_id: Some("p1".into()),
            }]),
            targets: Json(vec![target]),
        }
    }

    fn target(kind: &str, secret_id: Option<&str>, host: Option<&str>) -> PolicyTargetRow {
        PolicyTargetRow {
            kind: kind.into(),
            app_provider: None,
            app_tools: Vec::new(),
            app_connection_scope: None,
            app_connection_id: None,
            secret_id: secret_id.map(str::to_string),
            secret_scope: None,
            host_pattern: host.map(str::to_string),
            path_pattern: None,
            method: None,
        }
    }

    /// A key's permission on the vault: allow, ask or never.
    fn permission(secret: &str, level: &str) -> PolicyRuleV2Row {
        let action = if level == "never" { "block" } else { "allow" };
        let mut rule = row(
            &format!("perm-{secret}"),
            "permission",
            action,
            target("secret", Some(secret), None),
        );
        rule.require_approval = level == "ask";
        rule
    }

    /// A custom rule over every request to the LLM host.
    fn over_the_host(id: &str, action: &str) -> PolicyRuleV2Row {
        row(id, "custom", action, target("network", None, Some(LLM)))
    }

    /// What the permission says of a request going out again carrying
    /// `secret`.
    fn moves_to(
        proxy_ctx: &ProxyContext,
        secret: &str,
        workspace: Vec<PolicyRuleV2Row>,
    ) -> CarriedPermission {
        let mut secret_hosts = SecretHosts::default();
        for id in ["sub-a", "api"] {
            secret_hosts.by_id.insert(id.into(), vec![LLM.into()]);
        }
        let v2 = PolicyV2Rules {
            workspace,
            secret_hosts,
            profile_id: Some("p1".into()),
            ..Default::default()
        };
        carried_services_permission(
            proxy_ctx,
            LLM,
            "POST",
            MESSAGES,
            true,
            None,
            &[secret.to_string()],
            &v2,
            ConditionBody::Full(b"{}"),
        )
    }

    #[test]
    fn a_key_at_allow_takes_the_request_and_one_at_ask_waits_for_a_person() {
        for (level, said) in [
            ("allow", CarriedPermission::Allow),
            ("ask", CarriedPermission::Ask),
            ("never", CarriedPermission::Refuse),
        ] {
            let rules = vec![permission("sub-a", "allow"), permission("api", level)];
            assert_eq!(moves_to(&ctx(), "api", rules), said, "api at {level}");
        }
    }

    /// A rule over every key let this request out already, counted once or
    /// approved by a person. It does not stop the move, nor count it again.
    #[test]
    fn a_rule_over_every_key_does_not_stop_the_move() {
        let mut rate = over_the_host("rate", "allow");
        rate.rate_limit = Some(3);
        rate.rate_limit_window = Some("hour".into());
        let mut ask = over_the_host("ask", "allow");
        ask.require_approval = true;
        for custom in [rate, ask] {
            let rules = vec![custom, permission("api", "allow")];
            assert_eq!(moves_to(&ctx(), "api", rules), CarriedPermission::Allow);
        }
    }

    /// A key the session holds through a rule of its own, not a permission
    /// row: that rule let the request out already.
    #[test]
    fn a_key_with_no_permission_row_takes_it() {
        let pick = over_the_host("pick", "allow");
        assert_eq!(
            moves_to(&ctx(), "api", vec![pick, permission("sub-a", "ask")]),
            CarriedPermission::Allow
        );
    }

    #[test]
    fn a_context_without_identity_never_moves() {
        let mut c = ctx();
        c.session_id = None;
        assert_eq!(
            moves_to(&c, "api", vec![permission("api", "allow")]),
            CarriedPermission::Refuse
        );
    }
}

#[cfg(test)]
mod secret_read_floor_tests {
    use super::*;
    use db::{PolicyIdentityRow, PolicyRuleV2Row, PolicyTargetRow};
    use sqlx::types::Json;

    const GH: &str = "api.github.com";
    const ALERTS: &str = "/repos/acme/web/secret-scanning/alerts?state=open";

    fn ctx() -> ProxyContext {
        ProxyContext {
            workspace_id: Some("w1".into()),
            organization_id: Some("o1".into()),
            session_id: Some("s1".into()),
            session_name: None,
            session_token: "not-a-onecli-token".into(),
            unclaimed_until_ms: None,
        }
    }

    /// One rule for the session on every GitHub API path.
    fn rule(action: &str, require_approval: bool, rate_limit: Option<i32>) -> PolicyRuleV2Row {
        PolicyRuleV2Row {
            id: "r1".into(),
            logical_id: "lr1".into(),
            name: "github".into(),
            source: "custom".into(),
            priority: 1,
            is_default: false,
            action: action.into(),
            rate_limit,
            rate_limit_window: rate_limit.map(|_| "minute".to_string()),
            require_approval,
            conditions: None,
            identities: Json(vec![PolicyIdentityRow {
                user_id: None,
                group_id: None,
                profile_id: Some("p1".into()),
            }]),
            targets: Json(vec![PolicyTargetRow {
                kind: "network".into(),
                app_provider: None,
                app_tools: Vec::new(),
                app_connection_scope: None,
                app_connection_id: None,
                secret_id: None,
                secret_scope: None,
                host_pattern: Some(GH.into()),
                path_pattern: Some("/*".into()),
                method: None,
            }]),
        }
    }

    fn rules(rows: Vec<PolicyRuleV2Row>) -> PolicyV2Rules {
        PolicyV2Rules {
            workspace: rows,
            profile_id: Some("p1".into()),
            ..Default::default()
        }
    }

    /// The live decision on a GET of `path`, credentialed or not.
    async fn decide(
        rows: Vec<PolicyRuleV2Row>,
        path: &str,
        has_injections: bool,
        cache: &dyn CacheStore,
    ) -> (PolicyDecision, Option<MatchedRule>) {
        let v2 = rules(rows);
        let none = ConditionBody::None;
        evaluate(
            &ctx(),
            GH,
            "GET",
            path,
            none,
            has_injections,
            false,
            None,
            &[],
            cache,
            &v2,
        )
        .await
    }

    /// Held by the gateway itself: an approval no rule names.
    fn held_by_floor(decision: &(PolicyDecision, Option<MatchedRule>)) -> bool {
        matches!(&decision.0, PolicyDecision::ManualApproval { rule_id } if rule_id.is_empty())
            && decision.1.is_none()
    }

    #[tokio::test]
    async fn a_plain_allow_or_no_rule_at_all_still_asks() {
        let cache = cache::in_memory();
        let allow = || vec![rule("allow", false, None)];
        assert!(held_by_floor(&decide(allow(), ALERTS, true, &*cache).await));
        assert!(held_by_floor(
            &decide(Vec::new(), ALERTS, true, &*cache).await
        ));
        // The same rule decides every other GitHub read alone.
        let (decision, _) = decide(allow(), "/repos/acme/web", true, &*cache).await;
        assert!(matches!(decision, PolicyDecision::Allow));
    }

    #[tokio::test]
    async fn a_block_still_blocks_and_an_asking_rule_keeps_its_approval() {
        let cache = cache::in_memory();
        let (decision, _) = decide(vec![rule("block", false, None)], ALERTS, true, &*cache).await;
        assert!(matches!(decision, PolicyDecision::Blocked { .. }));

        let deny_default = PolicyRuleV2Row {
            is_default: true,
            targets: Json(Vec::new()),
            ..rule("block", false, None)
        };
        let (decision, _) = decide(vec![deny_default], ALERTS, true, &*cache).await;
        assert!(matches!(decision, PolicyDecision::BlockedByDefaultPolicy));

        let (decision, matched) =
            decide(vec![rule("allow", true, None)], ALERTS, true, &*cache).await;
        assert!(matches!(decision, PolicyDecision::ManualApproval { rule_id } if rule_id == "r1"));
        assert_eq!(matched.map(|m| m.logical_id).as_deref(), Some("lr1"));
    }

    #[tokio::test]
    async fn a_rate_limited_allow_asks_without_spending_its_budget() {
        let cache = cache::in_memory();
        let limited = || vec![rule("allow", false, Some(1))];
        for _ in 0..3 {
            assert!(held_by_floor(
                &decide(limited(), ALERTS, true, &*cache).await
            ));
        }
        // The one request the limit allows is still unspent.
        let (first, _) = decide(limited(), "/repos/acme/web", true, &*cache).await;
        assert!(matches!(first, PolicyDecision::Allow));
        let (second, _) = decide(limited(), "/repos/acme/web", true, &*cache).await;
        assert!(matches!(second, PolicyDecision::RateLimited { .. }));
    }

    #[tokio::test]
    async fn an_uncredentialed_request_is_decided_by_the_rules_alone() {
        let cache = cache::in_memory();
        let (decision, _) = decide(vec![rule("allow", false, None)], ALERTS, false, &*cache).await;
        assert!(matches!(decision, PolicyDecision::Allow));
    }

    #[test]
    fn the_gateway_never_reads_one_on_the_agents_behalf() {
        let v2 = rules(vec![rule("allow", false, None)]);
        let may_get = |path| would_allow(&ctx(), GH, "GET", path, true, false, None, &[], &v2);
        assert!(!may_get(ALERTS));
        assert!(may_get("/repos/acme/web"));
    }

    /// `ctx()` with one identity part removed, for each part.
    fn without_each_part() -> Vec<(&'static str, ProxyContext)> {
        let mut no_org = ctx();
        no_org.organization_id = None;
        let mut no_workspace = ctx();
        no_workspace.workspace_id = None;
        let mut no_session = ctx();
        no_session.session_id = None;
        vec![
            ("organization", no_org),
            ("workspace", no_workspace),
            ("session", no_session),
        ]
    }

    #[tokio::test]
    async fn a_missing_identity_part_blocks_even_with_no_rules() {
        let cache = cache::in_memory();
        // No rules at all: the full identity decides Allow, the control.
        let empty = rules(Vec::new());
        let full = evaluate(
            &ctx(),
            GH,
            "GET",
            "/repos/acme/web",
            ConditionBody::None,
            false,
            false,
            None,
            &[],
            &*cache,
            &empty,
        )
        .await;
        assert!(matches!(full.0, PolicyDecision::Allow));
        for (part, proxy_ctx) in without_each_part() {
            for v2 in [rules(Vec::new()), rules(vec![rule("allow", false, None)])] {
                let (decision, matched) = evaluate(
                    &proxy_ctx,
                    GH,
                    "GET",
                    "/repos/acme/web",
                    ConditionBody::None,
                    false,
                    false,
                    None,
                    &[],
                    &*cache,
                    &v2,
                )
                .await;
                assert!(
                    matches!(decision, PolicyDecision::BlockedByDefaultPolicy),
                    "missing {part} must block, got {decision:?}"
                );
                assert!(matched.is_none(), "missing {part} names no rule");
            }
        }
    }

    #[test]
    fn a_missing_identity_part_is_never_a_plain_allow() {
        let v2 = rules(vec![rule("allow", false, None)]);
        assert!(would_allow(
            &ctx(),
            GH,
            "GET",
            "/repos/acme/web",
            false,
            false,
            None,
            &[],
            &v2
        ));
        for (part, proxy_ctx) in without_each_part() {
            assert!(
                !would_allow(
                    &proxy_ctx,
                    GH,
                    "GET",
                    "/repos/acme/web",
                    false,
                    false,
                    None,
                    &[],
                    &v2
                ),
                "missing {part} must not allow"
            );
        }
    }

    fn previewed(
        rows: Vec<PolicyRuleV2Row>,
        path: &str,
        has_injections: bool,
    ) -> (PreviewDecision, Option<MatchedRule>) {
        preview(
            &ctx(),
            GH,
            "GET",
            path,
            has_injections,
            false,
            None,
            &[],
            &rules(rows),
        )
    }

    /// The real decision in the preview's words. A rate limit that is not
    /// used up reads as a plain allow on the real side.
    fn in_preview_words(decision: PolicyDecision) -> PreviewDecision {
        match decision {
            PolicyDecision::Allow => PreviewDecision::Allow,
            PolicyDecision::Blocked { rule_name } => PreviewDecision::Blocked { rule_name },
            PolicyDecision::BlockedByDefaultPolicy => PreviewDecision::BlockedByDefault,
            PolicyDecision::ManualApproval { rule_id } => {
                PreviewDecision::NeedsApproval { rule_id }
            }
            PolicyDecision::RateLimited {
                rule_name,
                limit,
                window,
                ..
            } => PreviewDecision::AllowWithinLimit {
                rule_name,
                limit,
                window,
            },
        }
    }

    /// For every kind of decision that has no rate limit in it, the preview
    /// and the real decision are the same, and name the same rule.
    #[tokio::test]
    async fn a_preview_decides_as_the_real_decision_does() {
        let deny_default = || PolicyRuleV2Row {
            is_default: true,
            targets: Json(Vec::new()),
            ..rule("block", false, None)
        };
        let cases: Vec<(&str, Vec<PolicyRuleV2Row>, &str, bool)> = vec![
            ("no rule", Vec::new(), "/repos/acme/web", true),
            (
                "allow",
                vec![rule("allow", false, None)],
                "/repos/acme/web",
                true,
            ),
            (
                "block",
                vec![rule("block", false, None)],
                "/repos/acme/web",
                true,
            ),
            (
                "deny default",
                vec![deny_default()],
                "/repos/acme/web",
                true,
            ),
            (
                "asks",
                vec![rule("allow", true, None)],
                "/repos/acme/web",
                true,
            ),
            (
                "secret read, allow",
                vec![rule("allow", false, None)],
                ALERTS,
                true,
            ),
            ("secret read, no rule", Vec::new(), ALERTS, true),
            (
                "secret read, block",
                vec![rule("block", false, None)],
                ALERTS,
                true,
            ),
            (
                "secret read, asks",
                vec![rule("allow", true, None)],
                ALERTS,
                true,
            ),
            (
                "secret read, limited",
                vec![rule("allow", false, Some(1))],
                ALERTS,
                true,
            ),
            (
                "secret read, no credential",
                vec![rule("allow", false, None)],
                ALERTS,
                false,
            ),
        ];
        let mut kinds = std::collections::HashSet::new();
        for (name, rows, path, has_injections) in cases {
            let cache = cache::in_memory();
            let (real, real_rule) = decide(rows.clone(), path, has_injections, &*cache).await;
            let (seen, seen_rule) = previewed(rows, path, has_injections);
            let real = in_preview_words(real);
            assert_eq!(seen, real, "{name}");
            assert_eq!(
                seen_rule.map(|m| m.logical_id),
                real_rule.map(|m| m.logical_id),
                "{name}: the rule named"
            );
            kinds.insert(std::mem::discriminant(&seen));
        }
        // Allow, blocked, blocked by default and needs approval were all reached.
        assert_eq!(kinds.len(), 4);
    }

    /// A rate-limited allow previews as an allow that names its limit, and
    /// previewing never spends it: after many previews the one request the
    /// limit allows is still there, and the next one is still refused.
    #[tokio::test]
    async fn a_preview_never_counts_against_a_rate_limit() {
        let cache = cache::in_memory();
        let limited = || vec![rule("allow", false, Some(1))];
        for _ in 0..25 {
            let (seen, matched) = previewed(limited(), "/repos/acme/web", true);
            assert_eq!(
                seen,
                PreviewDecision::AllowWithinLimit {
                    rule_name: "github".into(),
                    limit: 1,
                    window: "minute",
                }
            );
            assert_eq!(matched.map(|m| m.logical_id).as_deref(), Some("lr1"));
        }
        let (first, _) = decide(limited(), "/repos/acme/web", true, &*cache).await;
        assert!(matches!(first, PolicyDecision::Allow));
        let (second, _) = decide(limited(), "/repos/acme/web", true, &*cache).await;
        assert!(matches!(second, PolicyDecision::RateLimited { .. }));
        // And a preview after the limit is used up says the same as before:
        // it does not read the counter either.
        let (after, _) = previewed(limited(), "/repos/acme/web", true);
        assert!(matches!(after, PreviewDecision::AllowWithinLimit { .. }));
    }

    #[test]
    fn a_preview_with_a_missing_identity_part_is_never_an_allow() {
        let v2 = rules(vec![rule("allow", false, None)]);
        for (part, proxy_ctx) in without_each_part() {
            let (seen, matched) = preview(
                &proxy_ctx,
                GH,
                "GET",
                "/repos/acme/web",
                false,
                false,
                None,
                &[],
                &v2,
            );
            assert_eq!(seen, PreviewDecision::BlockedByDefault, "missing {part}");
            assert!(matched.is_none());
        }
    }
}

#[cfg(test)]
mod preview_with_body_tests {
    use super::*;
    use db::{PolicyIdentityRow, PolicyRuleV2Row, PolicyTargetRow};
    use sqlx::types::Json;

    const GIT: &str = "github.com";
    const LFS_BATCH: &str = "/acme/app.git/info/lfs/objects/batch";
    const DOWNLOAD: &[u8] = br#"{"operation":"download","objects":[{"oid":"a","size":1}]}"#;
    const UPLOAD: &[u8] = br#"{"operation":"upload","objects":[{"oid":"a","size":1}]}"#;

    fn ctx() -> ProxyContext {
        ProxyContext {
            workspace_id: Some("w1".into()),
            organization_id: Some("o1".into()),
            session_id: Some("s1".into()),
            session_name: None,
            session_token: "not-a-onecli-token".into(),
            unclaimed_until_ms: None,
        }
    }

    /// The vault's permission on one GitHub tool.
    fn tool_rule(id: &str, tool: &str, action: &str, require_approval: bool) -> PolicyRuleV2Row {
        PolicyRuleV2Row {
            id: id.into(),
            logical_id: format!("l{id}"),
            name: tool.into(),
            source: "permission".into(),
            priority: 1,
            is_default: false,
            action: action.into(),
            rate_limit: None,
            rate_limit_window: None,
            require_approval,
            conditions: None,
            identities: Json(vec![PolicyIdentityRow {
                user_id: None,
                group_id: None,
                profile_id: Some("p1".into()),
            }]),
            targets: Json(vec![PolicyTargetRow {
                kind: "app".into(),
                app_provider: Some("github".into()),
                app_tools: vec![tool.into()],
                app_connection_scope: None,
                app_connection_id: None,
                secret_id: None,
                secret_scope: None,
                host_pattern: None,
                path_pattern: None,
                method: None,
            }]),
        }
    }

    /// Git clone asks, Git push is never.
    fn clone_asks_push_never() -> PolicyV2Rules {
        PolicyV2Rules {
            workspace: vec![
                tool_rule("clone", "git_clone", "allow", true),
                tool_rule("push", "git_push", "block", false),
            ],
            profile_id: Some("p1".into()),
            ..Default::default()
        }
    }

    fn lfs_batch(body: ConditionBody<'_>) -> PreviewDecision {
        preview_with_body(
            &ctx(),
            GIT,
            "POST",
            LFS_BATCH,
            body,
            true,
            false,
            None,
            &[],
            &clone_asks_push_never(),
        )
        .0
    }

    /// An LFS download is held by Git clone, and decided again on its body
    /// it is still that: an approval of it lets it go at its release.
    /// Decided on no body it reads as an upload, which Git push refuses:
    /// that was the approved download refused at its release.
    #[test]
    fn an_lfs_download_decided_on_its_body_is_the_clone_it_was_held_as() {
        assert!(matches!(
            lfs_batch(ConditionBody::Full(DOWNLOAD)),
            PreviewDecision::NeedsApproval { .. }
        ));
        assert!(matches!(
            lfs_batch(ConditionBody::Full(UPLOAD)),
            PreviewDecision::Blocked { .. }
        ));
        assert!(matches!(
            lfs_batch(ConditionBody::None),
            PreviewDecision::Blocked { .. }
        ));
        // A cut body is never read as a download.
        assert!(matches!(
            lfs_batch(ConditionBody::Truncated(DOWNLOAD)),
            PreviewDecision::Blocked { .. }
        ));
    }

    /// `preview` is `preview_with_body` with no body.
    #[test]
    fn a_preview_is_a_preview_with_no_body() {
        let v2 = clone_asks_push_never();
        assert_eq!(
            preview(&ctx(), GIT, "POST", LFS_BATCH, true, false, None, &[], &v2).0,
            lfs_batch(ConditionBody::None)
        );
    }
}
