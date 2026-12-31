//! Decode loaded published `policy_rules` rows into the engine's `NewRule`
//! list. The rows are already new-model, so this is a direct decode. Each scope
//! carries its own `priority` sequence; the evaluator combines the two levels.

use db::{ConnectionProviders, PolicyIdentityRow, PolicyRuleV2Row, PolicyTargetRow, SecretHosts};

use super::types::{Action, Identity, MethodFilter, NewRule, RateWindow, Scope, Target};

/// Decode each identity row to its `Identity` variant. Exactly one principal
/// column is set (the DB `one_principal` CHECK); the directory kinds
/// (user/group) are matched against the connection's resolved
/// principal set. A row with no principal (unreachable
/// given the CHECK) → `Unresolved`, which never matches. The rows were parsed from the aggregate JSON at
/// LOAD (`Json<Vec<…>>` on `PolicyRuleV2Row`); here we only map, so the
/// per-request path never re-parses JSON.
fn decode_identities(rows: &[PolicyIdentityRow]) -> Vec<Identity> {
    rows.iter()
        .map(|r| {
            if let Some(id) = &r.user_id {
                Identity::User(id.clone())
            } else if let Some(id) = &r.group_id {
                Identity::Group(id.clone())
            } else if let Some(id) = &r.profile_id {
                Identity::Profile(id.clone())
            } else {
                Identity::Unresolved
            }
        })
        .collect()
}

/// `network`/`app`/`secret`/`connection` → the matchable targets; an unknown kind
/// → `Unresolved`. A `secret` target resolves to its credential's host pattern(s)
/// via `secret_hosts`; a `connection` target resolves through `connection_providers`
/// (both loaded at connect) to a `Target::Connection` that KEEPS the id — the
/// decision binds to the connection that wins injection — carrying the target's
/// own `app_tools` (empty = the whole app, host-only; named = the tool fan-out,
/// honoring path/method/conditions — the same expansion as an app target). A
/// missing/deleted/foreign connection id isn't in the fenced map → `Unresolved`
/// (never matches — fail-closed, like a deleted secret).
fn decode_targets(
    rows: &[PolicyTargetRow],
    secret_hosts: &SecretHosts,
    connection_providers: &ConnectionProviders,
) -> Vec<Target> {
    rows.iter()
        .map(|r| match r.kind.as_str() {
            "network" => Target::Network {
                host_pattern: r.host_pattern.clone().unwrap_or_default(),
                path_pattern: r
                    .path_pattern
                    .as_deref()
                    .map(|p| inject::settled_path::settled(p).into_owned()),
                method: r.method.clone(),
            },
            "app" => match &r.app_provider {
                Some(provider) => Target::App {
                    provider: provider.clone(),
                    tools: r.app_tools.clone(),
                },
                None => Target::Unresolved,
            },
            "connection" => match r
                .app_connection_id
                .as_ref()
                .and_then(|id| connection_providers.by_id.get(id).map(|p| (id, p)))
            {
                // The id binds the decision to the connection that wins
                // injection; the target's own `app_tools` narrow which
                // endpoints match (empty = the connection's whole app).
                // Injection selection is separate (`inject_select`).
                Some((id, provider)) => Target::Connection {
                    id: id.clone(),
                    provider: provider.clone(),
                    tools: r.app_tools.clone(),
                    methods: MethodFilter::parse(r.method.as_deref()),
                },
                None => Target::Unresolved,
            },
            "secret" => Target::Secret {
                id: r.secret_id.clone(),
                host_patterns: secret_target_hosts(r, secret_hosts),
            },
            _ => Target::Unresolved,
        })
        .collect()
}

/// Resolve a `secret` target to the host pattern(s) it gates. A specific
/// `secret_id` → its host pattern(s) — a typed secret (OpenAI) covers several
/// (absent/deleted from the fenced set → none, so the target never matches —
/// fail-closed); a `secret_scope` → the union of the
/// org/workspace secrets' hosts. `secret_hosts` is org/workspace-fenced at
/// connect (`find_secret_hosts`), so a forged id/scope resolves to nothing.
fn secret_target_hosts(r: &PolicyTargetRow, secret_hosts: &SecretHosts) -> Vec<String> {
    if let Some(id) = &r.secret_id {
        secret_hosts.by_id.get(id).cloned().unwrap_or_default()
    } else if let Some(scope) = &r.secret_scope {
        match scope.as_str() {
            "workspace" => secret_hosts.workspace_hosts.clone(),
            "organization" => secret_hosts.org_hosts.clone(),
            _ => Vec::new(),
        }
    } else {
        Vec::new()
    }
}

fn rate_window(name: Option<&str>) -> Option<RateWindow> {
    match name {
        Some("minute") => Some(RateWindow::Minute),
        Some("hour") => Some(RateWindow::Hour),
        Some("day") => Some(RateWindow::Day),
        _ => None,
    }
}

/// Decode one loaded v2 row into a `NewRule`. `scope` comes from which loader
/// produced it. A malformed rate limit (≤ 0 or unknown window) is dropped to a
/// plain allow, matching the translator + the old gateway.
fn decode_row(
    row: &PolicyRuleV2Row,
    scope: Scope,
    secret_hosts: &SecretHosts,
    connection_providers: &ConnectionProviders,
) -> NewRule {
    NewRule {
        id: row.id.clone(),
        logical_id: row.logical_id.clone(),
        name: row.name.clone(),
        source: row.source.clone(),
        scope,
        // As stored. A negative priority sorts before 0 here, as it does in
        // the loaders' ORDER BY and in the API's evaluator.
        priority: row.priority,
        is_default: row.is_default,
        identities: decode_identities(&row.identities.0),
        targets: decode_targets(&row.targets.0, secret_hosts, connection_providers),
        action: if row.action == "block" {
            Action::Block
        } else {
            Action::Allow
        },
        require_approval: row.require_approval,
        rate_limit: row
            .rate_limit
            .and_then(|v| u64::try_from(v).ok())
            .filter(|&v| v > 0),
        rate_limit_window: rate_window(row.rate_limit_window.as_deref()),
        conditions: row.conditions.clone(),
    }
}

/// How many principal columns an identity row sets. The DB CHECK
/// (`policy_rule_identities_one_principal`) allows exactly one, so any other
/// count is a corrupt row. Every principal column must be listed here: a
/// column left out makes its identity read as zero principals, which refuses
/// every CONNECT for its organization. `profile_id` (a vault permission) is
/// the fourth.
fn principal_count(identity: &PolicyIdentityRow) -> usize {
    [
        identity.user_id.is_some(),
        identity.group_id.is_some(),
        identity.profile_id.is_some(),
    ]
    .into_iter()
    .filter(|set| *set)
    .count()
}

/// Refuse a loaded rule set the engine could only read in part. Each check is
/// a shape the DB CHECKs already forbid (or, for `action`, the API never
/// writes), so this is never hit in normal running. If one slips through, the
/// load fails and the CONNECT is refused like any other load error, because
/// decoding it leniently would change what the rule does: an unknown action
/// would become an allow, and a block rule with an unreadable identity or
/// target would never match. The error names the rule id and the field only.
pub(super) fn check_rows(rows: &[PolicyRuleV2Row]) -> anyhow::Result<()> {
    for row in rows {
        let id = &row.id;
        if row.action != "allow" && row.action != "block" {
            anyhow::bail!("policy v2: rule {id} has an unknown action");
        }
        if row.identities.0.iter().any(|i| principal_count(i) != 1) {
            anyhow::bail!("policy v2: rule {id} has an identity that is not exactly one principal");
        }
        for t in &row.targets.0 {
            let readable = match t.kind.as_str() {
                "network" => t.host_pattern.is_some(),
                "app" | "connection" | "secret" => true,
                _ => false,
            };
            if !readable {
                anyhow::bail!("policy v2: rule {id} has a target that cannot be read");
            }
        }
    }
    Ok(())
}

/// Assemble the (borrowed) org + workspace loaded rows into the new-model rule list
/// the evaluator walks. Borrowed because the rows live in the resolved bundle
/// (loaded at connection resolution) and are decoded per request off the hot path.
///
/// `source="equipment"` rows are DROPPED here by SOURCE: they materialize
/// the equipment/injection model — their connection/secret target names a credential
/// to inject at connect, not a policy decision, so the block/allow engine must not see
/// them. Dropping by source is load-bearing now that a `secret` target PERMITS its
/// host: an undropped equipment secret rule would wrongly grant its host. It also
/// neutralizes a rule orphaned to zero targets by an FK cascade when its
/// secret/connection is deleted (the Layer-1 empty-targets guard catches that too).
pub(super) fn assemble_v2(
    org_rows: &[PolicyRuleV2Row],
    workspace_rows: &[PolicyRuleV2Row],
    secret_hosts: &SecretHosts,
    connection_providers: &ConnectionProviders,
) -> Vec<NewRule> {
    org_rows
        .iter()
        .filter(|row| !row.is_injection_only())
        .map(|row| decode_row(row, Scope::Organization, secret_hosts, connection_providers))
        .chain(
            workspace_rows
                .iter()
                .filter(|row| !row.is_injection_only())
                .map(|row| decode_row(row, Scope::Workspace, secret_hosts, connection_providers)),
        )
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sqlx::types::Json;

    fn row(
        action: &str,
        identities: serde_json::Value,
        targets: serde_json::Value,
    ) -> PolicyRuleV2Row {
        // The rows arrive pre-decoded (Json<Vec<…>>); parse the fixture JSON the
        // same way the load path does.
        PolicyRuleV2Row {
            id: "r1".to_string(),
            logical_id: "lr1".to_string(),
            name: "rule".to_string(),
            source: "custom".to_string(),
            priority: 3,
            is_default: false,
            action: action.to_string(),
            rate_limit: None,
            rate_limit_window: None,
            require_approval: false,
            conditions: None,
            identities: Json(serde_json::from_value(identities).unwrap_or_default()),
            targets: Json(serde_json::from_value(targets).unwrap_or_default()),
        }
    }

    #[test]
    fn a_negative_priority_is_kept_as_stored() {
        // The column is signed and the loaders order by it as it is. Read as
        // 0 it would tie with a rule at 0 and the id would decide between them.
        let mut stored = row(
            "allow",
            json!([]),
            json!([{ "kind": "network", "hostPattern": "api.example.com", "pathPattern": null, "method": null }]),
        );
        stored.priority = -1;
        let rules = assemble_v2(
            &[],
            &[stored],
            &SecretHosts::default(),
            &ConnectionProviders::default(),
        );
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].priority, -1);
    }

    #[test]
    fn decodes_an_identity_with_no_principal_and_a_network_target() {
        let rows = vec![row(
            "block",
            json!([{ "userId": null, "groupId": null }]),
            json!([{ "kind": "network", "hostPattern": "api.example.com", "pathPattern": "/*", "method": "GET" }]),
        )];
        let rules = assemble_v2(
            &[],
            &rows,
            &SecretHosts::default(),
            &ConnectionProviders::default(),
        );
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].action, Action::Block);
        assert_eq!(rules[0].scope, Scope::Workspace);
        assert_eq!(rules[0].priority, 3);
        match &rules[0].identities[..] {
            [Identity::Unresolved] => {}
            other => {
                panic!("an identity with no principal must decode to Unresolved, got {other:?}")
            }
        }
        match &rules[0].targets[..] {
            [Target::Network {
                host_pattern,
                method,
                ..
            }] => {
                assert_eq!(host_pattern, "api.example.com");
                assert_eq!(method.as_deref(), Some("GET"));
            }
            other => panic!("expected one network target, got {other:?}"),
        }
    }

    #[test]
    fn decodes_app_target() {
        let rows = vec![row(
            "allow",
            json!([]),
            json!([{ "kind": "app", "appProvider": "gmail", "appTools": ["read_emails"] }]),
        )];
        let rules = assemble_v2(
            &rows,
            &[],
            &SecretHosts::default(),
            &ConnectionProviders::default(),
        );
        assert_eq!(rules[0].scope, Scope::Organization);
        match &rules[0].targets[..] {
            [Target::App { provider, tools }] => {
                assert_eq!(provider, "gmail");
                assert_eq!(tools, &["read_emails".to_string()]);
            }
            other => panic!("expected one app target, got {other:?}"),
        }
    }

    #[test]
    fn decodes_directory_identities() {
        // Step 6: user / group identities decode to their own
        // variants (matched against the connection's principal set), no longer
        // `Unresolved`.
        let rows = vec![
            row(
                "allow",
                json!([{ "userId": "u1", "groupId": null }]),
                json!([]),
            ),
            row(
                "allow",
                json!([{ "userId": null, "groupId": "g1" }]),
                json!([]),
            ),
        ];
        let rules = assemble_v2(
            &rows,
            &[],
            &SecretHosts::default(),
            &ConnectionProviders::default(),
        );
        assert!(matches!(&rules[0].identities[..], [Identity::User(id)] if id == "u1"));
        assert!(matches!(&rules[1].identities[..], [Identity::Group(id)] if id == "g1"));
    }

    #[test]
    fn connection_target_resolves_to_its_connection() {
        // A connection target decodes through the fenced connect-time provider
        // map to a `Connection` target that KEEPS the id — decisions bind to
        // the connection that wins injection (no tools → the provider's whole
        // app, host-only, same expansion as `App`).
        let providers = ConnectionProviders {
            by_id: [("c1".to_string(), "gmail".to_string())]
                .into_iter()
                .collect(),
        };
        let rows = vec![row(
            "allow",
            json!([{ "userId": null, "groupId": "g1" }]),
            json!([{ "kind": "connection", "appConnectionId": "c1" }]),
        )];
        let rules = assemble_v2(&[], &rows, &SecretHosts::default(), &providers);
        assert!(matches!(&rules[0].identities[..], [Identity::Group(id)] if id == "g1"));
        match &rules[0].targets[..] {
            [Target::Connection {
                id,
                provider,
                tools,
                methods,
            }] => {
                assert_eq!(id, "c1");
                assert_eq!(provider, "gmail");
                assert!(tools.is_empty());
                assert_eq!(*methods, MethodFilter::Any);
            }
            other => panic!("expected a connection target, got {other:?}"),
        }
    }

    #[test]
    fn connection_target_unresolved_when_missing_from_fenced_map() {
        // A connection id absent from the fenced map (deleted in the cache window,
        // or a forged/foreign id the fence excluded) → `Unresolved` (never
        // matches — fail-closed, like a deleted secret).
        let rows = vec![row(
            "allow",
            json!([]),
            json!([{ "kind": "connection", "appConnectionId": "gone" }]),
        )];
        let rules = assemble_v2(
            &[],
            &rows,
            &SecretHosts::default(),
            &ConnectionProviders::default(),
        );
        assert!(matches!(rules[0].targets[..], [Target::Unresolved]));
    }

    #[test]
    fn equipment_source_rules_are_dropped_from_block_allow() {
        // Injection-only: an `equipment` rule (even a well-formed allow) must not
        // reach the block/allow engine. A `custom` sibling is kept.
        let mut equip = row("allow", json!([]), json!([]));
        equip.source = "equipment".to_string();
        let keep = row("block", json!([]), json!([]));
        let rules = assemble_v2(
            &[equip, keep],
            &[],
            &SecretHosts::default(),
            &ConnectionProviders::default(),
        );
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].action, Action::Block);
    }

    #[test]
    fn decodes_rate_limit_and_drops_malformed() {
        let mut good = row("allow", json!([]), json!([]));
        good.rate_limit = Some(100);
        good.rate_limit_window = Some("hour".to_string());
        let mut bad = row("allow", json!([]), json!([]));
        bad.rate_limit = Some(0); // malformed → dropped
        bad.rate_limit_window = Some("hour".to_string());
        let rules = assemble_v2(
            &[good, bad],
            &[],
            &SecretHosts::default(),
            &ConnectionProviders::default(),
        );
        assert_eq!(rules[0].rate_limit, Some(100));
        assert_eq!(rules[0].rate_limit_window, Some(RateWindow::Hour));
        assert_eq!(rules[1].rate_limit, None);
    }

    /// A good rule of each target kind passes, the control for the refusals.
    #[test]
    fn every_readable_row_passes_the_check() {
        let rows = vec![
            row(
                "block",
                json!([{ "userId": "u1" }, { "groupId": "g1" }, { "profileId": "p1" }]),
                json!([
                    { "kind": "network", "hostPattern": "api.example.com" },
                    { "kind": "app", "appProvider": "github" },
                    { "kind": "connection", "appConnectionId": "c1" },
                    { "kind": "secret", "secretId": "s1" }
                ]),
            ),
            row("allow", json!([]), json!([])),
        ];
        assert!(check_rows(&rows).is_ok());
    }

    #[test]
    fn a_row_read_in_part_refuses_the_load() {
        let cases = [
            ("unknown action", row("deny", json!([]), json!([]))),
            (
                "identity with no principal",
                row("block", json!([{}]), json!([])),
            ),
            (
                "identity with two principals",
                row(
                    "block",
                    json!([{ "groupId": "g1", "userId": "u1" }]),
                    json!([]),
                ),
            ),
            (
                "identity with a profile and a person",
                row(
                    "block",
                    json!([{ "userId": "u1", "profileId": "p1" }]),
                    json!([]),
                ),
            ),
            (
                "identity naming nobody",
                row("block", json!([{}]), json!([])),
            ),
            (
                "unknown target kind",
                row("block", json!([]), json!([{ "kind": "wildcard" }])),
            ),
            (
                "network target with no host",
                row("block", json!([]), json!([{ "kind": "network" }])),
            ),
        ];
        for (what, bad) in cases {
            let good = row("allow", json!([]), json!([]));
            let err = check_rows(&[good, bad]).expect_err(what);
            let text = err.to_string();
            assert!(text.contains("rule r1"), "{what}: names the rule: {text}");
        }
    }

    /// Identities and targets JSON that does not parse never becomes an
    /// empty list at load: `Json<Vec<..>>` fails to decode, which fails the
    /// row fetch, which `load_connect_v2` returns as a load error.
    #[test]
    fn malformed_identities_or_targets_json_fails_to_decode() {
        for bad in [
            json!({ "not": "a list" }),
            json!([{ "profileId": 7 }]),
            json!("x"),
        ] {
            assert!(serde_json::from_value::<Vec<PolicyIdentityRow>>(bad).is_err());
        }
        for bad in [
            json!({ "kind": "network" }),
            json!([{ "hostPattern": "h" }]),
            json!(1),
        ] {
            assert!(serde_json::from_value::<Vec<PolicyTargetRow>>(bad).is_err());
        }
    }
}
