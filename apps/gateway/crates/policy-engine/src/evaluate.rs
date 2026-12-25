//! The first-match policy engine (mirrors evaluator.ts).
//!
//! Two-level: per-scope first-match (org, then workspace), combined by strictest,
//! with each level's Default Rule as its fallback verdict (deny wins). Splitting
//! the levels and combining by strictest lets one WORKSPACE rule shadow (loosen
//! or tighten) another within the workspace level, by priority, while NEVER
//! letting a workspace rule override an org rule.
//!
//! The per-rule network MATCH routes through the gateway's own
//! `connect::host_matches` + `policy::matches_request`, so matching is
//! byte-identical to the live path (path glob, method, conditions, and the
//! git-receive-pack bridge).

use policy::{matches_request, ConditionBody, PolicyAction, PolicyRule};

#[cfg(test)]
use super::types::Decision;
use super::types::{strictness_rank, Action, Identity, NewRule, PolicyRequest, Scope, Target};

fn identity_matches(rule: &NewRule, request: &PolicyRequest) -> bool {
    rule.identities.is_empty()
        || rule.identities.iter().any(|i| match i {
            Identity::User(id) => request.user_ids.contains(id),
            Identity::Group(id) => request.group_ids.contains(id),
            Identity::Profile(id) => request.profile_id.as_deref() == Some(id.as_str()),
            Identity::Unresolved => false,
        })
}

/// Build a throwaway `policy::PolicyRule` so the network match routes through the
/// gateway's exact `matches_request`. `action` must be the owning rule's
/// POLARITY (`polarity_of`), not a placeholder: it decides how an UNKNOWN
/// body-condition result on a truncated body resolves (#999) — restrictive
/// rules match (fail closed), permissive rules don't.
fn pseudo_rule(
    path_pattern: Option<&str>,
    method: Option<String>,
    conditions: &Option<serde_json::Value>,
    action: PolicyAction,
) -> PolicyRule {
    PolicyRule {
        name: String::new(),
        path_pattern: path_pattern.unwrap_or("*").to_string(),
        method,
        action,
        conditions_raw: conditions.clone(),
    }
}

/// The rule's truncation polarity as a `policy::PolicyAction`: restrictive
/// (Block / approval / rate-limit — exactly `strictness_rank < 3`) → `Block`,
/// plain allow → `Allow`. Threaded into every throwaway matcher rule so
/// `condition_match::matches` can fail closed on a truncated body.
fn polarity_of(rule: &NewRule) -> PolicyAction {
    if strictness_rank(rule) < 3 {
        PolicyAction::Block
    } else {
        PolicyAction::Allow
    }
}

fn target_matches(
    target: &Target,
    rule: &NewRule,
    request: &PolicyRequest,
    body: ConditionBody<'_>,
) -> bool {
    match target {
        Target::Network {
            host_pattern,
            path_pattern,
            method,
        } => {
            common::util::host_matches(&request.host, host_pattern)
                && matches_request(
                    &pseudo_rule(
                        path_pattern.as_deref(),
                        method.clone(),
                        &rule.conditions,
                        polarity_of(rule),
                    ),
                    &request.method,
                    &request.path,
                    body,
                )
        }
        Target::App { provider, tools } => super::catalog::app_target_matches(
            provider,
            tools,
            &request.host,
            &request.method,
            &request.path,
            body,
            &rule.conditions,
            polarity_of(rule),
        ),
        // A connection target binds to the account that won injection: it
        // matches only when this request's winning injected connection is
        // exactly this one AND the provider/tools fan-out hits (the same
        // expansion as `App`). No winner (uncredentialed, secret-served, or the
        // non-serving wipe) → never matches — fail-closed for allow AND block.
        Target::Connection {
            id,
            provider,
            tools,
            methods,
        } => {
            if request.winning_connection_id.as_deref() != Some(id.as_str()) {
                return false;
            }
            // A remote MCP server is in no catalog: its URL decided that the
            // connection serves this request, and it has no tools to narrow by.
            if apps::remote_mcp::is_remote_mcp(provider) {
                return tools.is_empty() && methods.allows(&request.method);
            }
            (!tools.is_empty() || methods.allows(&request.method))
                && super::catalog::app_target_matches(
                    provider,
                    tools,
                    &request.host,
                    &request.method,
                    &request.path,
                    body,
                    &rule.conditions,
                    polarity_of(rule),
                )
        }
        // A secret gates its host: it matches when the request host matches ANY of
        // the secret's resolved host patterns (host-only, mirroring the connect-time
        // injection filter so permit ⟺ inject). `request.host` is already
        // port-stripped (the policy host), so `host_matches` needs no extra strip.
        // Empty patterns (unresolved/deleted secret) → never matches (fail-closed).
        //
        // A service permission rule governs its SERVICE, not the host: its secret
        // target matches only when this request carries that secret. A sibling
        // key's rule on the same host then never decides for it, and a request
        // that carries no key is not decided by any key's permission. A
        // permission row with a level-scope target (none is written) matches
        // by host, as a custom rule does: fail closed.
        Target::Secret { id, host_patterns } => {
            let carried = match (rule.source.as_str(), id) {
                (PERMISSION_SOURCE, Some(id)) => {
                    request.injected_secret_ids.iter().any(|s| s == id)
                }
                _ => true,
            };
            carried
                && host_patterns
                    .iter()
                    .any(|h| common::util::host_matches(&request.host, h))
        }
        Target::Unresolved => false,
    }
}

/// The catalog tool a connection permission row names for this request: set when
/// `rule` is a vault permission (`source = "permission"`) that holds for approval and
/// one of its connection targets lists a tool the request hits (the dialog's
/// "Needs approval" row for exactly this action), and that tool is the only
/// one of the app's catalog describing the request (`catalog::is_sole_tool`:
/// a GraphQL endpoint every mutation shares names none). Everything else is
/// `None`: a permission's whole-app catch-all ("all other writes", no tools), a
/// custom or default rule, an org rule, a secret, a plain allow. The pending
/// row carries it so every card surface knows whether "Always allow" has a
/// permission to flip.
pub(super) fn always_allow_tool_of(
    rule: &NewRule,
    request: &PolicyRequest,
    body: ConditionBody<'_>,
) -> Option<common::always_allow_tool::AlwaysAllowTool> {
    if rule.source != "permission"
        || rule.scope != Scope::Workspace
        || !rule.require_approval
        || rule.action != Action::Allow
    {
        return None;
    }
    rule.targets.iter().find_map(|target| match target {
        Target::Connection {
            id,
            provider,
            tools,
            ..
        } if request.winning_connection_id.as_deref() == Some(id.as_str()) && !tools.is_empty() => {
            super::catalog::matched_tool(
                provider,
                tools,
                &request.host,
                &request.method,
                &request.path,
                body,
                &rule.conditions,
                polarity_of(rule),
            )
            .filter(|tool_id| {
                super::catalog::is_sole_tool(
                    provider,
                    tool_id,
                    &request.host,
                    &request.method,
                    &request.path,
                )
            })
            .map(|tool_id| common::always_allow_tool::AlwaysAllowTool {
                service_id: id.clone(),
                tool_id: tool_id.clone(),
            })
        }
        _ => None,
    })
}

fn rule_matches(rule: &NewRule, request: &PolicyRequest, body: ConditionBody<'_>) -> bool {
    // A non-default rule matches only when it names at least one target AND one of
    // them matches. Empty targets = matches NOTHING (fail-closed): "match every
    // request" is the Default Rule's terminal job or an explicit network wildcard,
    // never an empty target list. This also neutralizes an orphaned rule whose only
    // connection/secret target was deleted (the FK cascade leaves it with zero
    // targets) — it goes inert instead of silently matching everything. Only
    // non-default rules reach here (`first_match` skips the default, whose "any" is
    // its level's default fallback), so the terminal Default Rules are unaffected.
    identity_matches(rule, request)
        && !rule.targets.is_empty()
        && rule
            .targets
            .iter()
            .any(|t| target_matches(t, rule, request, body))
}

/// The `source` of a service permission rule (the vault's per-service levels).
const PERMISSION_SOURCE: &str = "permission";

struct LevelMatch<'a> {
    rank: u8,
    rule: &'a NewRule,
}

/// The service a service permission rule governs: the secret or connection its
/// target names. A permission rule with no service target (none is written
/// today) is its own group, keyed by its row id.
fn service_key(rule: &NewRule) -> &str {
    rule.targets
        .iter()
        .find_map(|t| match t {
            Target::Secret { id: Some(id), .. } => Some(id.as_str()),
            Target::Connection { id, .. } => Some(id.as_str()),
            _ => None,
        })
        .unwrap_or(rule.id.as_str())
}

/// One level's verdict, from two layers over the rules in priority order:
///
/// - the custom layer: the first matching rule that is not a service
///   permission (custom, app permission, ...), first-match as
///   documented;
/// - the service layer: service permission rules grouped by the service they
///   govern. Inside one service the first match decides (its tool rows come
///   before its switch row, so a tool's own level beats the switch). Across
///   services the strictest decides, the earliest on a tie.
///
/// The level verdict is the stricter of the two, the custom rule on a tie: a
/// custom rule can tighten a service but never loosen a carried service's level,
/// and a service never loosens a custom rule. A service rule matches only when
/// the request carries that service, so the strictest of THOSE services decides.
fn level_match<'a>(
    rules: &[&'a NewRule],
    request: &PolicyRequest,
    body: ConditionBody<'_>,
) -> Option<LevelMatch<'a>> {
    let ordered = in_order(rules);
    let custom = ordered
        .iter()
        .filter(|r| r.source != PERMISSION_SOURCE)
        .find(|r| rule_matches(r, request, body))
        .map(|rule| LevelMatch {
            rank: strictness_rank(rule),
            rule,
        });
    match (custom, service_match(&ordered, request, body)) {
        (Some(c), Some(i)) => Some(if i.rank < c.rank { i } else { c }),
        (c, i) => c.or(i),
    }
}

/// The service layer of one level (see [`level_match`]): the strictest of
/// the services `request` carries, each decided by its first matching
/// permission rule in `ordered`, the earliest on a tie.
fn service_match<'a>(
    ordered: &[&'a NewRule],
    request: &PolicyRequest,
    body: ConditionBody<'_>,
) -> Option<LevelMatch<'a>> {
    // Services already decided by their first match. A request carries a
    // handful of services, so a linear scan beats a set.
    let mut decided: Vec<&str> = Vec::new();
    let mut service: Option<LevelMatch<'a>> = None;
    for rule in ordered.iter().filter(|r| r.source == PERMISSION_SOURCE) {
        let key = service_key(rule);
        if decided.contains(&key) || !rule_matches(rule, request, body) {
            continue;
        }
        decided.push(key);
        let rank = strictness_rank(rule);
        if service.as_ref().is_none_or(|m| rank < m.rank) {
            service = Some(LevelMatch { rank, rule });
        }
    }
    service
}

/// The permission rule that decides for the services `request` carries,
/// alone: each level's service layer, the stricter of the two, the org's on
/// a tie. `None` when no carried service has a permission rule. Every other
/// rule is left out: none of them turns on which credential a request
/// carries.
pub(super) fn carried_service_rule<'a>(
    rules: &'a [NewRule],
    request: &PolicyRequest,
    body: ConditionBody<'_>,
) -> Option<&'a NewRule> {
    [Scope::Organization, Scope::Workspace]
        .into_iter()
        .filter_map(|scope| {
            let level: Vec<&NewRule> = rules
                .iter()
                .filter(|r| !r.is_default && r.scope == scope)
                .collect();
            service_match(&in_order(&level), request, body)
        })
        .min_by_key(|m| m.rank)
        .map(|m| m.rule)
}

fn in_order<'a>(rules: &[&'a NewRule]) -> Vec<&'a NewRule> {
    let mut ordered: Vec<&'a NewRule> = rules.to_vec();
    // Priority, then the stable id, then the row id: a total order that does
    // not move when two rules share a priority. A publish gives every rule a
    // new row `id`, so `id` alone cannot hold a tie still; `logical_id` is
    // copied from the draft onto each published row, so it can. `id` is last
    // only to keep the order total (nothing makes `logical_id` unique).
    // Mirrors `ORDER BY r.priority, r.logical_id, r.id` and the API's
    // `POLICY_RULE_ORDER`. Both ids are lowercase-hex UUIDs, so Rust byte
    // order == Postgres text order: the ports agree on ties, and a mixed-case
    // id format would break that.
    ordered.sort_by(|a, b| {
        a.priority
            .cmp(&b.priority)
            .then_with(|| a.logical_id.cmp(&b.logical_id))
            .then_with(|| a.id.cmp(&b.id))
    });
    ordered
}

#[cfg(test)]
fn to_decision(rule: &NewRule) -> Decision {
    if rule.action == Action::Block {
        return Decision::block();
    }
    if rule.require_approval {
        return Decision::allow_approval();
    }
    match (rule.rate_limit, rule.rate_limit_window) {
        (Some(limit), Some(window)) => Decision::allow_rate(limit, window),
        _ => Decision::allow(),
    }
}

/// The winning outcome of a first-match evaluation: a concrete rule, a
/// deny-default (either level's Default Rule Block, when enforced — carrying
/// THAT Default Rule so telemetry can attribute it, org-first when both
/// block), or a plain allow. The live enforce path needs the winning RULE
/// (its id/name + rate modifier); the corpus/materialization path collapses
/// it to a `Decision`.
pub(super) enum Outcome<'a> {
    Rule(&'a NewRule),
    DenyDefault(Option<&'a NewRule>),
    Allow,
}

/// The uniform per-level default law: each level's verdict is its
/// first matching rule, else its Default Rule; the stricter verdict wins
/// (deny-wins). A level with no rules and no Default Rule contributes no
/// verdict. Default-Block verdicts are gated by the `enforce_deny` carve
/// (managed, non-LLM requests only); explicit rule blocks are unconditional.
/// Mirrors evaluateNew.
pub(super) fn evaluate_outcome<'a>(
    rules: &'a [NewRule],
    request: &PolicyRequest,
    body: ConditionBody<'_>,
) -> Outcome<'a> {
    let org_explicit: Vec<&NewRule> = rules
        .iter()
        .filter(|r| !r.is_default && r.scope == Scope::Organization)
        .collect();
    let workspace_explicit: Vec<&NewRule> = rules
        .iter()
        .filter(|r| !r.is_default && r.scope == Scope::Workspace)
        .collect();

    let org_match = level_match(&org_explicit, request, body);
    let workspace_match = level_match(&workspace_explicit, request, body);

    // A Default Rule Block is a HARD FLOOR at its level: the org default's Block
    // may not be opened by a workspace ALLOW (only an org allow rule or an org
    // allow posture opens the door), and symmetrically a workspace default Block
    // (allowlist mode) may not be opened by an org ALLOW — an org allow is
    // "permission"; the workspace mirrors the allows it wants. Computed up front
    // so the one-sided match arms can defer to them.
    let org_default = rules
        .iter()
        .find(|r| r.is_default && r.scope == Scope::Organization);
    let org_default_blocks =
        org_default.is_some_and(|d| d.action == Action::Block && request.enforce_deny());
    let workspace_default = rules
        .iter()
        .find(|r| r.is_default && r.scope == Scope::Workspace);
    let workspace_default_blocks =
        workspace_default.is_some_and(|d| d.action == Action::Block && request.enforce_deny());

    // Combine by strictest (lower rank = stricter); on a tie keep the org match
    // so the org rate modifier wins, matching the oracle's org-first Pass 3.
    let best = match (org_match, workspace_match) {
        (Some(o), Some(p)) => Some(if p.rank < o.rank { p } else { o }),
        // A lone org ALLOW can't punch through the workspace default Block
        // (allowlist mode) — defer to the deny-default below. An org BLOCK still
        // applies (it only tightens). Approval/rate rules are Action::Allow, so
        // they defer too — symmetric with the org-floor arm below.
        (Some(o), None) if o.rule.action == Action::Allow && workspace_default_blocks => None,
        (Some(o), None) => Some(o),
        // A lone workspace ALLOW can't punch through the org default Block (the hard
        // floor) — defer to the deny-default below. A workspace BLOCK still applies
        // (it only tightens), and an allow-posture org lets the workspace allow win.
        (None, Some(p)) if p.rule.action == Action::Allow && org_default_blocks => None,
        (None, Some(p)) => Some(p),
        (None, None) => None,
    };
    if let Some(m) = best {
        return Outcome::Rule(m.rule);
    }

    // No explicit rule survived → the level defaults decide; deny wins.
    // Attribution is org-first (the org default is the outer floor).
    if org_default_blocks {
        return Outcome::DenyDefault(org_default);
    }
    if workspace_default_blocks {
        return Outcome::DenyDefault(workspace_default);
    }
    Outcome::Allow
}

/// Decide `request` against a rule set, collapsed to a normalized `Decision` — the
/// cross-port corpus parity path (the live enforce path uses `evaluate` →
/// `PolicyDecision`). Mirrors evaluateNew. Test-only since the shadow was retired.
#[cfg(test)]
pub(super) fn evaluate_new(
    rules: &[NewRule],
    request: &PolicyRequest,
    body: ConditionBody<'_>,
) -> Decision {
    match evaluate_outcome(rules, request, body) {
        Outcome::Rule(rule) => to_decision(rule),
        Outcome::DenyDefault(_) => Decision::block_by_default(),
        Outcome::Allow => Decision::allow(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A minimal non-default workspace rule that matches `request()` — empty
    /// identities ("any") + a `Network` target on the request host.
    fn matching_rule(id: &str, priority: i32, action: Action) -> NewRule {
        NewRule {
            id: id.to_string(),
            logical_id: id.to_string(),
            name: String::new(),
            source: "custom".to_string(),
            scope: Scope::Workspace,
            priority,
            is_default: false,
            identities: Vec::new(),
            targets: vec![Target::Network {
                host_pattern: "api.example.com".to_string(),
                path_pattern: None,
                method: None,
            }],
            action,
            require_approval: false,
            rate_limit: None,
            rate_limit_window: None,
            conditions: None,
        }
    }

    fn request() -> PolicyRequest {
        PolicyRequest {
            host: "api.example.com".to_string(),
            path: "/x".to_string(),
            method: "GET".to_string(),
            user_ids: Vec::new(),
            group_ids: Vec::new(),
            has_injections: false,
            is_llm_host: false,
            winning_connection_id: None,
            profile_id: None,
            injected_secret_ids: Vec::new(),
        }
    }

    /// A remote MCP server's host is in no catalog: its rows decide by the
    /// connection that serves the request, and never another connection's.
    #[test]
    fn a_remote_mcp_row_decides_for_the_connection_that_serves() {
        use super::super::types::MethodFilter;
        let of = |id: &str| Target::Connection {
            id: id.to_string(),
            provider: "remote-mcp".to_string(),
            tools: Vec::new(),
            methods: MethodFilter::parse(None),
        };
        let mut req = request();
        req.host = "mcp.example.com".to_string();
        req.path = "/mcp".to_string();
        req.method = "POST".to_string();
        let hits = |target: Target, req: &PolicyRequest| {
            let mut rule = matching_rule("m", 2, Action::Block);
            rule.targets = vec![target];
            target_matches(&rule.targets[0], &rule, req, ConditionBody::None)
        };
        assert!(!hits(of("mcp-1"), &req));

        req.winning_connection_id = Some("mcp-1".to_string());
        assert!(hits(of("mcp-1"), &req));
        assert!(!hits(of("mcp-2"), &req));
    }

    /// Two rules sharing a priority resolve by their STABLE id (lower first),
    /// not by the row id and not by insertion or DB-row order. The row ids here
    /// are in the opposite order to the stable ids, as they can be after a
    /// publish, so a sort by row id picks the other rule. The API's evaluator
    /// test uses the same two rules (`evaluator-tie-order.test.ts`).
    #[test]
    fn equal_priority_first_match_is_deterministic_by_stable_id() {
        let mut allow = matching_rule("row-2", 5, Action::Allow);
        allow.logical_id = "stable-a".to_string();
        let mut block = matching_rule("row-1", 5, Action::Block);
        block.logical_id = "stable-b".to_string();
        let req = request();

        let ab = level_match(&[&allow, &block], &req, ConditionBody::None).expect("a match");
        assert_eq!(ab.rule.logical_id, "stable-a", "lower stable id wins");

        let ba = level_match(&[&block, &allow], &req, ConditionBody::None).expect("a match");
        assert_eq!(
            ba.rule.logical_id, "stable-a",
            "reversed insertion order still picks the lower stable id"
        );
    }

    /// A negative priority sorts before 0, as the loaders' `ORDER BY
    /// r.priority, r.logical_id, r.id` and the API's evaluator order it. The
    /// block's id sorts first on purpose: were the two read as equal, the id
    /// would hand the block the win.
    #[test]
    fn a_negative_priority_comes_before_zero() {
        let allow = matching_rule("b", -1, Action::Allow);
        let block = matching_rule("a", 0, Action::Block);
        let req = request();

        for rules in [[&allow, &block], [&block, &allow]] {
            let first = level_match(&rules, &req, ConditionBody::None).expect("both match");
            assert_eq!(first.rule.id, "b", "the rule at -1 is first");
        }
        assert_eq!(
            evaluate_new(&[allow, block], &req, ConditionBody::None),
            Decision::allow(),
            "the allow at -1 decides"
        );
    }

    /// Two rows that share a priority AND a stable id (nothing forbids it)
    /// still have one order: the row id decides, in either insertion order.
    #[test]
    fn equal_priority_and_stable_id_falls_back_to_the_row_id() {
        let mut first = matching_rule("row-1", 5, Action::Allow);
        first.logical_id = "stable-a".to_string();
        let mut second = matching_rule("row-2", 5, Action::Block);
        second.logical_id = "stable-a".to_string();
        let req = request();

        let ab = level_match(&[&first, &second], &req, ConditionBody::None).expect("a match");
        assert_eq!(ab.rule.id, "row-1");
        let ba = level_match(&[&second, &first], &req, ConditionBody::None).expect("a match");
        assert_eq!(ba.rule.id, "row-1");
    }

    /// A conditioned rule the request would need the body's TAIL to decide.
    fn conditioned_rule(id: &str, action: Action) -> NewRule {
        let mut rule = matching_rule(id, 5, action);
        rule.conditions = Some(serde_json::json!([
            { "target": "body", "operator": "contains", "value": "wire-transfer" }
        ]));
        rule
    }

    /// The truncation polarity law (#999), proven at the ENGINE level — the
    /// full first-match pipeline (rule_matches → target_matches → pseudo_rule
    /// → condition_match), not just the condition matcher: on a truncated
    /// prefix that does NOT carry the value, a Block decides Block (fail
    /// closed) while an Allow does not match at all (nothing granted on
    /// unseen bytes).
    #[test]
    fn truncated_body_polarity_holds_through_the_engine() {
        let req = request();
        let prefix = ConditionBody::Truncated(b"an innocuous prefix");

        assert_eq!(
            evaluate_new(&[conditioned_rule("b1", Action::Block)], &req, prefix),
            Decision::block(),
            "restrictive rule must decide Block on a truncated miss"
        );
        assert_eq!(
            evaluate_new(&[conditioned_rule("a1", Action::Allow)], &req, prefix),
            Decision::allow(),
            "the Allow must NOT match (falls through to a plain allow — under \
             a deny-default it would then be blocked, never granted)"
        );

        // A definite hit in the prefix matches for BOTH polarities.
        let hit = ConditionBody::Truncated(b"initiate a wire-transfer now");
        assert_eq!(
            evaluate_new(&[conditioned_rule("b1", Action::Block)], &req, hit),
            Decision::block()
        );

        // On the FULL body the same miss is a definite non-match — the
        // fail-closed arm never fires on a complete body.
        assert_eq!(
            evaluate_new(
                &[conditioned_rule("b1", Action::Block)],
                &req,
                ConditionBody::Full(b"an innocuous prefix")
            ),
            Decision::allow(),
            "a complete body without the value must not block"
        );
    }

    /// The load-bearing consequence of the Allow polarity: in allowlist mode
    /// (deny-default), a truncated miss on the Allow's condition means the
    /// Allow does not match and the DEFAULT BLOCK decides — the request is
    /// refused, never granted on unseen bytes. Both polarities are fail-closed.
    #[test]
    fn truncated_allow_condition_falls_to_the_deny_default() {
        let mut default_block = matching_rule("zz-default", 999, Action::Block);
        default_block.is_default = true;
        default_block.targets = Vec::new();
        let rules = [conditioned_rule("a1", Action::Allow), default_block];

        // The deny-default carve requires credentialed, non-LLM traffic.
        let mut req = request();
        req.has_injections = true;

        assert_eq!(
            evaluate_new(&rules, &req, ConditionBody::Truncated(b"innocuous")),
            Decision::block_by_default(),
            "allowlist mode: a truncated miss must fall to the default Block"
        );
        assert_eq!(
            evaluate_new(&rules, &req, ConditionBody::Full(b"has wire-transfer")),
            Decision::allow(),
            "the same allow still works on a full body that carries the value"
        );
    }

    /// The tool an Always allow click flips, on a held request: a permission
    /// row that asks, whose target lists the tool the request hits, names it;
    /// the permission's tool-less catch-all, a custom rule, and a plain allow
    /// name none.
    #[test]
    fn always_allow_tool_is_named_only_for_a_listed_tool_on_an_asking_permission_row() {
        use super::super::types::MethodFilter;
        let req = PolicyRequest {
            host: "api.attio.com".to_string(),
            path: "/v2/objects/people/records/4f9c2d1e".to_string(),
            method: "PATCH".to_string(),
            user_ids: Vec::new(),
            group_ids: Vec::new(),
            has_injections: true,
            is_llm_host: false,
            winning_connection_id: Some("conn-1".to_string()),
            profile_id: None,
            injected_secret_ids: Vec::new(),
        };
        let permission_row = |tools: Vec<&str>| {
            let mut rule = matching_rule("g", 2, Action::Allow);
            rule.source = "permission".to_string();
            rule.require_approval = true;
            rule.targets = vec![Target::Connection {
                id: "conn-1".to_string(),
                provider: "attio".to_string(),
                tools: tools.into_iter().map(str::to_string).collect(),
                methods: MethodFilter::Any,
            }];
            rule
        };

        let asks = permission_row(vec!["create_record", "update_record", "delete_record"]);
        let tool = always_allow_tool_of(&asks, &req, ConditionBody::None).expect("named");
        assert_eq!(tool.service_id, "conn-1");
        assert_eq!(
            tool.tool_id, "update_record",
            "the tool the PATCH hits, not its neighbours"
        );

        let catch_all = permission_row(vec![]);
        assert!(
            always_allow_tool_of(&catch_all, &req, ConditionBody::None).is_none(),
            "the tool-less 'all other writes' row names no tool"
        );

        let other_tools = permission_row(vec!["create_record"]);
        assert!(
            always_allow_tool_of(&other_tools, &req, ConditionBody::None).is_none(),
            "a row whose tools the request misses names none"
        );

        let mut custom = permission_row(vec!["update_record"]);
        custom.source = "custom".to_string();
        assert!(
            always_allow_tool_of(&custom, &req, ConditionBody::None).is_none(),
            "only a permission row has a tool to flip"
        );

        let mut plain_allow = permission_row(vec!["update_record"]);
        plain_allow.require_approval = false;
        assert!(
            always_allow_tool_of(&plain_allow, &req, ConditionBody::None).is_none(),
            "an allow that does not hold has nothing to flip"
        );

        let mut other_conn = req.clone();
        other_conn.winning_connection_id = Some("conn-2".to_string());
        assert!(
            always_allow_tool_of(&asks, &other_conn, ConditionBody::None).is_none(),
            "a different winning connection is not this permission"
        );

        let mut org_row = permission_row(vec!["update_record"]);
        org_row.scope = Scope::Organization;
        assert!(
            always_allow_tool_of(&org_row, &req, ConditionBody::None).is_none(),
            "an org rule is never named on a row every member reads"
        );
    }

    #[test]
    fn a_profile_rule_matches_only_the_sessions_on_that_profile() {
        let mut never = matching_rule("p", 1, Action::Block);
        never.identities = vec![Identity::Profile("prof-1".to_string())];
        let mut on_profile = request();
        on_profile.profile_id = Some("prof-1".to_string());
        assert_eq!(
            evaluate_new(&[never.clone()], &on_profile, ConditionBody::None).action,
            Action::Block
        );
        let mut other_profile = request();
        other_profile.profile_id = Some("prof-2".to_string());
        assert_eq!(
            evaluate_new(&[never.clone()], &other_profile, ConditionBody::None).action,
            Action::Allow,
            "another vault's profile is not this one"
        );
        assert_eq!(
            evaluate_new(&[never], &request(), ConditionBody::None).action,
            Action::Allow,
            "a session whose vault has no profile is on no profile"
        );
    }

    /// A rule whose identity has no principal decodes to `Unresolved` and
    /// matches nobody, so it cannot allow past the profile's never.
    #[test]
    fn a_rule_with_no_principal_matches_nobody() {
        let mut leftover = matching_rule("a", 1, Action::Allow);
        leftover.identities = vec![Identity::Unresolved];
        let mut never = matching_rule("p", 2, Action::Block);
        never.identities = vec![Identity::Profile("prof-1".to_string())];
        let mut on_profile = request();
        on_profile.profile_id = Some("prof-1".to_string());
        assert_eq!(
            evaluate_new(&[leftover.clone(), never], &on_profile, ConditionBody::None).action,
            Action::Block
        );
        let mut block = leftover;
        block.action = Action::Block;
        assert_eq!(
            evaluate_new(&[block], &on_profile, ConditionBody::None).action,
            Action::Allow
        );
    }

    /// Every Linear mutation is `POST /graphql`: the operation is in the
    /// body, not the request line, so no single tool is the request's and a
    /// click on "Create issue" must never flip "Delete issue" (the first
    /// listed match). MUTATION-PROOF: without `is_sole_tool` this names one.
    #[test]
    fn a_graphql_mutation_names_no_always_allow_tool() {
        use super::super::types::MethodFilter;
        let req = PolicyRequest {
            host: "api.linear.app".to_string(),
            path: "/graphql".to_string(),
            method: "POST".to_string(),
            user_ids: Vec::new(),
            group_ids: Vec::new(),
            has_injections: true,
            is_llm_host: false,
            winning_connection_id: Some("conn-1".to_string()),
            profile_id: None,
            injected_secret_ids: Vec::new(),
        };
        let mut rule = matching_rule("g", 2, Action::Allow);
        rule.source = "permission".to_string();
        rule.require_approval = true;
        rule.targets = vec![Target::Connection {
            id: "conn-1".to_string(),
            provider: "linear".to_string(),
            tools: ["create_comment", "create_issue", "delete_issue"]
                .into_iter()
                .map(str::to_string)
                .collect(),
            methods: MethodFilter::Any,
        }];
        let body = br#"{"query":"mutation { issueCreate(input: {}) { success } }"}"#;
        assert!(always_allow_tool_of(&rule, &req, ConditionBody::Full(body)).is_none());
    }
}

/// Service permission rules (`source = "permission"`): each governs its service,
/// a request is decided by the strictest of the services it carries, and a
/// custom rule can tighten a service but never loosen it.
#[cfg(test)]
mod service_permission_tests {
    use super::super::types::{Decision, MethodFilter};
    use super::*;

    const HOST: &str = "httpbin.org";
    const PROFILE: &str = "prof-1";

    #[derive(Clone, Copy)]
    enum Level {
        Allow,
        Ask,
        Never,
    }

    fn levelled(mut rule: NewRule, level: Level) -> NewRule {
        match level {
            Level::Allow => {}
            Level::Ask => rule.require_approval = true,
            Level::Never => rule.action = Action::Block,
        }
        rule
    }

    fn base(id: &str, priority: i32, source: &str, targets: Vec<Target>) -> NewRule {
        NewRule {
            id: id.to_string(),
            logical_id: id.to_string(),
            name: id.to_string(),
            source: source.to_string(),
            scope: Scope::Workspace,
            priority,
            is_default: false,
            identities: vec![Identity::Profile(PROFILE.to_string())],
            targets,
            action: Action::Allow,
            require_approval: false,
            rate_limit: None,
            rate_limit_window: None,
            conditions: None,
        }
    }

    /// A key's permission row, as `writeServicePermissionsInTx` writes it.
    fn key(id: &str, priority: i32, host: &str, level: Level) -> NewRule {
        levelled(
            base(
                &format!("perm-{id}"),
                priority,
                "permission",
                vec![Target::Secret {
                    id: Some(id.to_string()),
                    host_patterns: vec![host.to_string()],
                }],
            ),
            level,
        )
    }

    /// A connection permission row: one tool, or the switch (no tools).
    fn conn(id: &str, priority: i32, tools: &[&str], level: Level) -> NewRule {
        levelled(
            base(
                &format!("perm-{id}-{}", tools.join("-")),
                priority,
                "permission",
                vec![Target::Connection {
                    id: id.to_string(),
                    provider: "attio".to_string(),
                    tools: tools.iter().map(|t| (*t).to_string()).collect(),
                    methods: MethodFilter::Any,
                }],
            ),
            level,
        )
    }

    fn custom(id: &str, priority: i32, host: &str, level: Level) -> NewRule {
        levelled(
            base(
                id,
                priority,
                "custom",
                vec![Target::Network {
                    host_pattern: host.to_string(),
                    path_pattern: None,
                    method: None,
                }],
            ),
            level,
        )
    }

    fn carrying(ids: &[&str]) -> PolicyRequest {
        PolicyRequest {
            host: HOST.to_string(),
            path: "/get".to_string(),
            method: "GET".to_string(),
            user_ids: Vec::new(),
            group_ids: Vec::new(),
            has_injections: !ids.is_empty(),
            is_llm_host: false,
            winning_connection_id: None,
            profile_id: Some(PROFILE.to_string()),
            injected_secret_ids: ids.iter().map(|s| (*s).to_string()).collect(),
        }
    }

    fn decide(rules: &[NewRule], req: &PolicyRequest) -> Decision {
        evaluate_new(rules, req, ConditionBody::None)
    }

    fn winner<'a>(rules: &'a [NewRule], req: &PolicyRequest) -> Option<&'a str> {
        match evaluate_outcome(rules, req, ConditionBody::None) {
            Outcome::Rule(r) => Some(r.id.as_str()),
            _ => None,
        }
    }

    /// Two write orders of a pair of rules.
    fn both_orders(a: NewRule, b: NewRule) -> [Vec<NewRule>; 2] {
        let mut a2 = a.clone();
        let mut b2 = b.clone();
        a2.priority = b.priority;
        b2.priority = a.priority;
        [vec![a, b], vec![a2, b2]]
    }

    #[test]
    fn an_ask_key_is_held_whatever_its_allow_sibling_and_write_order() {
        for rules in both_orders(
            key("a", 10, HOST, Level::Allow),
            key("b", 11, HOST, Level::Ask),
        ) {
            let req = carrying(&["a", "b"]);
            assert_eq!(decide(&rules, &req), Decision::allow_approval());
            // The held card names the ask key's own rule.
            assert_eq!(winner(&rules, &req), Some("perm-b"));
            // Carrying only the allow key: no hold.
            assert_eq!(decide(&rules, &carrying(&["a"])), Decision::allow());
        }
    }

    #[test]
    fn a_never_key_is_not_carried_and_does_not_refuse_its_allow_sibling() {
        for rules in both_orders(
            key("a", 10, HOST, Level::Allow),
            key("n", 11, HOST, Level::Never),
        ) {
            // inject_select skips a block row, so only the allow key rides.
            assert_eq!(decide(&rules, &carrying(&["a"])), Decision::allow());
            // Were the never key carried, it would refuse.
            assert_eq!(decide(&rules, &carrying(&["a", "n"])), Decision::block());
        }
    }

    #[test]
    fn three_keys_are_decided_by_the_strictest_carried() {
        let keys = [
            key("a", 10, HOST, Level::Allow),
            key("k", 11, HOST, Level::Ask),
            key("n", 12, HOST, Level::Never),
        ];
        for order in [[0, 1, 2], [2, 1, 0], [1, 2, 0], [2, 0, 1]] {
            let rules: Vec<NewRule> = order
                .iter()
                .enumerate()
                .map(|(p, &i)| {
                    let mut r = keys[i].clone();
                    r.priority = 10 + i32::try_from(p).unwrap();
                    r
                })
                .collect();
            assert_eq!(
                decide(&rules, &carrying(&["a", "k"])),
                Decision::allow_approval()
            );
            assert_eq!(decide(&rules, &carrying(&["a"])), Decision::allow());
            assert_eq!(
                decide(&rules, &carrying(&["k"])),
                Decision::allow_approval()
            );
        }
    }

    #[test]
    fn a_wildcard_ask_key_decides_only_when_carried() {
        for rules in both_orders(
            key("a", 10, "api.example.com", Level::Allow),
            key("w", 11, "*.example.com", Level::Ask),
        ) {
            let mut req = carrying(&["a"]);
            req.host = "api.example.com".to_string();
            assert_eq!(decide(&rules, &req), Decision::allow());
            req.injected_secret_ids.push("w".to_string());
            assert_eq!(decide(&rules, &req), Decision::allow_approval());
        }
    }

    #[test]
    fn a_request_that_carries_no_key_is_not_decided_by_any_key() {
        let rules = vec![
            key("k", 10, HOST, Level::Ask),
            key("n", 11, HOST, Level::Never),
        ];
        assert_eq!(decide(&rules, &carrying(&[])), Decision::allow());
        assert_eq!(winner(&rules, &carrying(&[])), None);
    }

    /// The narrowing: a key's allow no longer permits a call that does not
    /// carry it, so an allowlist vault refuses an uncredentialed call off the
    /// key's path. Fail closed.
    #[test]
    fn an_allowlist_vault_refuses_a_call_that_does_not_carry_the_key() {
        let mut default = custom("default", 1000, "*", Level::Never);
        default.is_default = true;
        default.targets = Vec::new();
        let rules = vec![key("a", 10, HOST, Level::Allow), default];
        let mut off_path = carrying(&[]);
        off_path.has_injections = true; // a path-scoped key that does not apply here
        assert_eq!(decide(&rules, &off_path), Decision::block_by_default());
        assert_eq!(decide(&rules, &carrying(&["a"])), Decision::allow());
    }

    #[test]
    fn a_tools_row_beats_its_own_switch_both_ways() {
        let read = "/v2/objects/people/records/r1";
        let mut req = carrying(&[]);
        req.host = "api.attio.com".to_string();
        req.path = read.to_string();
        req.winning_connection_id = Some("c1".to_string());
        req.has_injections = true;
        // Switch ask, the read tool allow: a read goes through unheld.
        let rules = vec![
            conn("c1", 10, &["get_record"], Level::Allow),
            conn("c1", 11, &[], Level::Ask),
        ];
        assert_eq!(decide(&rules, &req), Decision::allow());
        req.method = "DELETE".to_string();
        assert_eq!(decide(&rules, &req), Decision::allow_approval());
        // Switch allow, the read tool ask: the read is held, the rest is not.
        let rules = vec![
            conn("c1", 10, &["get_record"], Level::Ask),
            conn("c1", 11, &[], Level::Allow),
        ];
        assert_eq!(decide(&rules, &req), Decision::allow());
        req.method = "GET".to_string();
        assert_eq!(decide(&rules, &req), Decision::allow_approval());
        // An ask switch with no tools holds every call.
        let rules = vec![conn("c1", 10, &[], Level::Ask)];
        assert_eq!(decide(&rules, &req), Decision::allow_approval());
    }

    /// A never switch does not take a tool's own row away: the tool
    /// at allow goes through, the tool at ask is held for approval, and
    /// every other call of the service is blocked.
    #[test]
    fn a_tools_row_beats_a_never_switch() {
        let mut req = carrying(&[]);
        req.host = "api.attio.com".to_string();
        req.path = "/v2/objects/people/records/r1".to_string();
        req.winning_connection_id = Some("c1".to_string());
        req.has_injections = true;
        let rules = vec![
            conn("c1", 10, &["get_record"], Level::Allow),
            conn("c1", 11, &["delete_record"], Level::Ask),
            conn("c1", 12, &[], Level::Never),
        ];
        // get_record, at allow.
        assert_eq!(decide(&rules, &req), Decision::allow());
        // delete_record, at ask.
        req.method = "DELETE".to_string();
        assert_eq!(decide(&rules, &req), Decision::allow_approval());
        // Any other tool has no row of its own: the switch decides.
        req.method = "POST".to_string();
        req.path = "/v2/objects/people/records".to_string();
        assert_eq!(decide(&rules, &req), Decision::block());
        // The same rows in any order of arrival: priority orders them.
        let reversed: Vec<NewRule> = rules.iter().rev().cloned().collect();
        assert_eq!(decide(&reversed, &req), Decision::block());
        req.method = "DELETE".to_string();
        req.path = "/v2/objects/people/records/r1".to_string();
        assert_eq!(decide(&reversed, &req), Decision::allow_approval());
        req.method = "GET".to_string();
        assert_eq!(decide(&reversed, &req), Decision::allow());
    }

    /// A row for every request outside the app's tools, narrowed by the
    /// stored `method` of its target (`None`: any method).
    fn other(id: &str, priority: i32, name: &str, method: Option<&str>, level: Level) -> NewRule {
        let mut rule = conn(id, priority, &[], level);
        rule.id = name.to_string();
        rule.targets = vec![Target::Connection {
            id: id.to_string(),
            provider: "attio".to_string(),
            tools: Vec::new(),
            methods: MethodFilter::parse(method),
        }];
        rule
    }

    /// Other reads and other writes at different levels, in the rows
    /// `permissionRowsOf` writes: the tool rows, then the stricter side
    /// narrowed to its methods, then the other side with no method.
    #[test]
    fn other_reads_and_other_writes_each_decide_their_own_methods() {
        // No tool of the catalog describes this path.
        let unlisted = |method: &str| {
            let mut req = carrying(&[]);
            req.host = "api.attio.com".to_string();
            req.path = "/v2/meetings".to_string();
            req.method = method.to_string();
            req.winning_connection_id = Some("c1".to_string());
            req.has_injections = true;
            req
        };
        let tool = |method: &str, path: &str| {
            let mut req = unlisted(method);
            req.path = path.to_string();
            req
        };
        let record = "/v2/objects/people/records/r1";
        let records = "/v2/objects/people/records";

        // Reads stricter: other reads ask, other writes allow.
        let rules = vec![
            conn("c1", 10, &["get_record"], Level::Allow),
            conn("c1", 11, &["delete_record"], Level::Never),
            other("c1", 12, "reads", Some("GET,HEAD"), Level::Ask),
            other("c1", 13, "writes", None, Level::Allow),
        ];
        for read in ["GET", "HEAD"] {
            let req = unlisted(read);
            assert_eq!(decide(&rules, &req), Decision::allow_approval());
            assert_eq!(winner(&rules, &req), Some("reads"));
        }
        assert_eq!(decide(&rules, &unlisted("POST")), Decision::allow());
        assert_eq!(winner(&rules, &unlisted("POST")), Some("writes"));
        // A tool with its own row: neither catch-all decides it. The read
        // tool at allow is not held by other reads, and the write tool at
        // never is not opened by other writes.
        assert_eq!(decide(&rules, &tool("GET", record)), Decision::allow());
        assert_eq!(decide(&rules, &tool("DELETE", record)), Decision::block());

        // Writes stricter: other writes ask, other reads allow.
        let rules = vec![
            conn("c1", 10, &["get_record"], Level::Ask),
            conn("c1", 11, &["create_record"], Level::Allow),
            other("c1", 12, "writes", Some("!GET,HEAD"), Level::Ask),
            other("c1", 13, "reads", None, Level::Allow),
        ];
        for read in ["GET", "HEAD"] {
            let req = unlisted(read);
            assert_eq!(decide(&rules, &req), Decision::allow());
            assert_eq!(winner(&rules, &req), Some("reads"));
        }
        assert_eq!(
            decide(&rules, &unlisted("POST")),
            Decision::allow_approval()
        );
        assert_eq!(winner(&rules, &unlisted("POST")), Some("writes"));
        // The write tool at allow is not held by other writes, and the read
        // tool at ask is not released by other reads.
        assert_eq!(decide(&rules, &tool("POST", records)), Decision::allow());
        assert_eq!(
            decide(&rules, &tool("GET", record)),
            Decision::allow_approval()
        );
    }

    #[test]
    fn a_key_and_a_connection_on_one_host_take_the_stricter() {
        let mut req = carrying(&["s"]);
        req.host = "api.attio.com".to_string();
        req.path = "/v2/objects/people/records/r1".to_string();
        req.winning_connection_id = Some("c1".to_string());
        for (ck, sk) in [(Level::Allow, Level::Ask), (Level::Ask, Level::Allow)] {
            for rules in both_orders(conn("c1", 10, &[], ck), key("s", 11, "api.attio.com", sk)) {
                assert_eq!(decide(&rules, &req), Decision::allow_approval());
            }
        }
    }

    #[test]
    fn a_custom_allow_before_an_ask_key_never_releases_it() {
        let rules = vec![
            custom("open", 1, HOST, Level::Allow),
            key("k", 10, HOST, Level::Ask),
        ];
        assert_eq!(
            decide(&rules, &carrying(&["k"])),
            Decision::allow_approval()
        );
        assert_eq!(winner(&rules, &carrying(&["k"])), Some("perm-k"));
    }

    /// Tightening only: a custom block written after an allow key used to
    /// lose to it by first match and now refuses.
    #[test]
    fn a_custom_block_after_an_allow_key_refuses() {
        let rules = vec![
            key("a", 1, HOST, Level::Allow),
            custom("shut", 10, HOST, Level::Never),
        ];
        assert_eq!(decide(&rules, &carrying(&["a"])), Decision::block());
    }

    /// At the approval rank the custom rule is named: flipping the service
    /// would not release the request.
    #[test]
    fn an_approval_tie_is_named_by_the_custom_rule() {
        let rules = vec![
            key("k", 1, HOST, Level::Ask),
            custom("hold", 10, HOST, Level::Ask),
        ];
        assert_eq!(winner(&rules, &carrying(&["k"])), Some("hold"));
    }

    #[test]
    fn a_custom_rate_limit_and_an_ask_key_hold() {
        let mut rate = custom("rate", 1, HOST, Level::Allow);
        rate.rate_limit = Some(5);
        rate.rate_limit_window = Some(super::super::types::RateWindow::Minute);
        let rules = vec![rate, key("k", 10, HOST, Level::Ask)];
        assert_eq!(
            decide(&rules, &carrying(&["k"])),
            Decision::allow_approval()
        );
        assert_eq!(
            decide(&rules, &carrying(&[])),
            Decision::allow_rate(5, super::super::types::RateWindow::Minute)
        );
    }

    /// The org and workspace levels still combine by strictest.
    #[test]
    fn an_org_rule_and_a_vault_key_combine_by_strictest() {
        let mut org = custom("org", 1, HOST, Level::Allow);
        org.scope = Scope::Organization;
        org.identities = Vec::new();
        let rules = vec![org.clone(), key("k", 10, HOST, Level::Ask)];
        assert_eq!(
            decide(&rules, &carrying(&["k"])),
            Decision::allow_approval()
        );
        let mut block = org;
        block.action = Action::Block;
        let rules = vec![block, key("a", 10, HOST, Level::Allow)];
        assert_eq!(decide(&rules, &carrying(&["a"])), Decision::block());
    }

    /// Two custom keys fill one slot and disambiguation keeps one: only the
    /// one carried decides.
    #[test]
    fn only_the_disambiguated_key_decides() {
        let rules = vec![
            key("x", 10, HOST, Level::Ask),
            key("y", 11, HOST, Level::Allow),
        ];
        assert_eq!(decide(&rules, &carrying(&["y"])), Decision::allow());
        assert_eq!(
            decide(&rules, &carrying(&["x"])),
            Decision::allow_approval()
        );
    }

    /// A permission row with a level-scope secret target (none is written)
    /// matches by host, so a never there still refuses: fail closed.
    #[test]
    fn a_level_scope_permission_target_fails_closed() {
        let mut rule = key("k", 10, HOST, Level::Never);
        rule.targets = vec![Target::Secret {
            id: None,
            host_patterns: vec![HOST.to_string()],
        }];
        assert_eq!(decide(&[rule], &carrying(&[])), Decision::block());
    }

    /// A custom rule's secret target keeps gating its host, carried or not.
    #[test]
    fn a_custom_secret_target_still_gates_by_host() {
        let mut rule = key("k", 10, HOST, Level::Never);
        rule.source = "custom".to_string();
        assert_eq!(decide(&[rule], &carrying(&[])), Decision::block());
    }
}
