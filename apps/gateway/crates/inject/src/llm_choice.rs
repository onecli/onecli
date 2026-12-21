//! Per-request choice among a session's LLM keys of one provider.
//!
//! A session can hold several keys of one LLM provider for a host: two
//! Claude subscriptions and an Anthropic API key, say. Every one of them
//! becomes a rule, tagged with its [`LlmKey`]. One per provider is the
//! default: it goes on a request that names no key of that provider
//! ([`crate::secret_inject::llm_key`] says which). A request names another
//! key with `x-onecli-service-id` (or a proxy username `service-<id>`), and
//! that key replaces its provider's default for that request only. Keys of
//! other providers, and every rule that is not an LLM key, are untouched.
//!
//! A key whose value could not be read stays among the rules, with no
//! credential and marked [`LlmKey::unavailable`]. A request it is chosen
//! for goes without a key of that provider, never with another one, and
//! is told why ([`take_unavailable`]).

use serde::{Deserialize, Serialize};

use crate::InjectionRule;

/// The LLM key an [`InjectionRule`] carries. Never a value: it is safe to
/// show to the agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmKey {
    /// The secret's id.
    pub id: String,
    /// The secret's name, shown to the agent choosing among keys.
    pub name: String,
    /// The secret type, the provider: `anthropic` | `openai`.
    pub provider: String,
    /// Whether it goes on a request that names no key of its provider. One
    /// key per provider is the default.
    pub default: bool,
    /// Its value could not be read (a decrypt failure, a secret manager out
    /// of reach): the rule carries no credential.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unavailable: bool,
}

impl InjectionRule {
    /// Whether this rule puts a credential on a request that names no key:
    /// every rule but an LLM key that is not its provider's default, or
    /// whose value could not be read.
    #[must_use]
    pub fn injects_unpinned(&self) -> bool {
        self.llm
            .as_ref()
            .is_none_or(|key| key.default && !key.unavailable)
    }
}

/// The rules one request goes with: of each provider's LLM keys, the one
/// `pin` names, else the provider's default. Every other rule is kept, in
/// order.
#[must_use]
pub fn choose_llm_keys(rules: Vec<InjectionRule>, pin: Option<&str>) -> Vec<InjectionRule> {
    let pinned_provider = pin.and_then(|pin| {
        rules
            .iter()
            .filter_map(|rule| rule.llm.as_ref())
            .find(|key| key.id == pin)
            .map(|key| key.provider.clone())
    });
    rules
        .into_iter()
        .filter(|rule| match &rule.llm {
            None => true,
            Some(key) if pinned_provider.as_deref() == Some(key.provider.as_str()) => {
                pin == Some(key.id.as_str())
            }
            Some(key) => key.default,
        })
        .collect()
}

/// Whether `id` names an LLM key among `rules`.
#[must_use]
pub fn names_llm_key(rules: &[InjectionRule], id: &str) -> bool {
    rules
        .iter()
        .any(|rule| rule.llm.as_ref().is_some_and(|key| key.id == id))
}

/// Takes the keys whose value could not be read out of the rules one
/// request to `request_path` goes with ([`choose_llm_keys`]'s answer), and
/// returns the first one's id whose rule serves that path. The request then
/// goes without a key of that provider, and an upstream auth failure is
/// answered `credential_unavailable`, naming it. A key scoped to other
/// paths would put nothing on this request, so it is not reported.
pub fn take_unavailable(rules: &mut Vec<InjectionRule>, request_path: &str) -> Option<String> {
    let id = rules
        .iter()
        .filter(|rule| crate::path_matches(request_path, &rule.path_pattern))
        .filter_map(|rule| rule.llm.as_ref())
        .find(|key| key.unavailable)
        .map(|key| key.id.clone());
    rules.retain(|rule| !rule.llm.as_ref().is_some_and(|key| key.unavailable));
    id
}

/// The LLM keys among `rules`, once each: by provider, the default first,
/// then by id. Rules come in no fixed order (the pools are read with no
/// `ORDER BY`), and the agent is shown this list, so it is sorted here.
#[must_use]
pub fn llm_keys(rules: &[InjectionRule]) -> Vec<&LlmKey> {
    let mut keys: Vec<&LlmKey> = Vec::new();
    for key in rules.iter().filter_map(|rule| rule.llm.as_ref()) {
        if !keys.iter().any(|known| known.id == key.id) {
            keys.push(key);
        }
    }
    keys.sort_by(|a, b| (&a.provider, !a.default, &a.id).cmp(&(&b.provider, !b.default, &b.id)));
    keys
}

/// The LLM keys a request on this host may choose between: every key of a
/// provider that has two or more. Listed to the agent in
/// `x-onecli-services`, so it learns the ids before it needs one.
#[must_use]
pub fn choosable_llm_keys(rules: &[InjectionRule]) -> Vec<&LlmKey> {
    let keys = llm_keys(rules);
    keys.iter()
        .copied()
        .filter(|key| {
            keys.iter()
                .any(|other| other.provider == key.provider && other.id != key.id)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Injection;

    fn key_rule(id: &str, provider: &str, default: bool) -> InjectionRule {
        InjectionRule {
            path_pattern: "*".to_string(),
            injections: vec![Injection::SetHeader {
                name: "x-key".to_string(),
                value: id.to_string().into(),
            }],
            secret: None,
            llm: Some(LlmKey {
                id: id.to_string(),
                name: format!("{id} name"),
                provider: provider.to_string(),
                default,
                unavailable: false,
            }),
            service: Some(common::service_ref::ServiceRef::secret(id)),
            allow_plain_http: false,
        }
    }

    fn other_rule() -> InjectionRule {
        InjectionRule {
            llm: None,
            ..key_rule("generic", "-", true)
        }
    }

    fn ids(rules: &[InjectionRule]) -> Vec<String> {
        rules
            .iter()
            .map(|rule| {
                rule.service
                    .as_ref()
                    .map_or("-", |s| s.id.as_str())
                    .to_string()
            })
            .collect()
    }

    /// Two Anthropic keys (sub-1 the default), two OpenAI keys and a custom
    /// secret.
    fn session_rules() -> Vec<InjectionRule> {
        vec![
            key_rule("sub-1", "anthropic", true),
            key_rule("api-key", "anthropic", false),
            other_rule(),
            key_rule("oa-1", "openai", true),
            key_rule("oa-2", "openai", false),
        ]
    }

    #[test]
    fn no_pin_keeps_each_providers_default_and_every_other_rule() {
        let chosen = choose_llm_keys(session_rules(), None);
        assert_eq!(ids(&chosen), ["sub-1", "generic", "oa-1"]);
    }

    #[test]
    fn a_pin_replaces_its_providers_default_only() {
        let chosen = choose_llm_keys(session_rules(), Some("api-key"));
        assert_eq!(ids(&chosen), ["api-key", "generic", "oa-1"]);

        let chosen = choose_llm_keys(session_rules(), Some("oa-2"));
        assert_eq!(ids(&chosen), ["sub-1", "generic", "oa-2"]);
    }

    #[test]
    fn a_pin_naming_a_default_or_no_llm_key_changes_nothing() {
        for pin in ["sub-1", "generic", "conn_1"] {
            let chosen = choose_llm_keys(session_rules(), Some(pin));
            assert_eq!(ids(&chosen), ["sub-1", "generic", "oa-1"], "{pin}");
        }
    }

    /// A key whose value could not be read: no credential, and marked.
    fn unreadable(id: &str, provider: &str, default: bool) -> InjectionRule {
        let mut rule = key_rule(id, provider, default);
        rule.injections.clear();
        if let Some(key) = rule.llm.as_mut() {
            key.unavailable = true;
        }
        rule
    }

    #[test]
    fn a_key_goes_on_unpinned_only_as_the_default_and_when_read() {
        let rules = session_rules();
        assert!(rules[0].injects_unpinned());
        assert!(!rules[1].injects_unpinned());
        assert!(rules[2].injects_unpinned());
        assert!(!unreadable("sub-1", "anthropic", true).injects_unpinned());
    }

    /// The key chosen for a request that could not be read leaves it with
    /// no key of its provider, never with another one, and is named.
    #[test]
    fn a_chosen_key_that_could_not_be_read_is_taken_out_and_named() {
        let rules = vec![
            unreadable("sub-1", "anthropic", true),
            unreadable("api-key", "anthropic", false),
            key_rule("sub-2", "anthropic", false),
            other_rule(),
        ];

        let take = |pin: Option<&str>| {
            let mut chosen = choose_llm_keys(rules.clone(), pin);
            (take_unavailable(&mut chosen, "/v1/messages"), ids(&chosen))
        };

        assert_eq!(take(None), (Some("sub-1".into()), vec!["generic".into()]));
        assert_eq!(
            take(Some("api-key")),
            (Some("api-key".into()), vec!["generic".into()])
        );
        assert_eq!(
            take(Some("sub-2")),
            (None, vec!["sub-2".into(), "generic".into()])
        );
    }

    /// A chosen key that could not be read, scoped to other paths, would
    /// put nothing on this request: it is taken out, and not reported.
    #[test]
    fn a_chosen_key_for_other_paths_is_not_reported() {
        let rules = vec![
            InjectionRule {
                path_pattern: "/v1/*".to_string(),
                ..unreadable("sub-1", "anthropic", true)
            },
            other_rule(),
        ];
        let take = |path: &str| {
            let mut chosen = choose_llm_keys(rules.clone(), None);
            (take_unavailable(&mut chosen, path), ids(&chosen))
        };

        assert_eq!(take("/health"), (None, vec!["generic".into()]));
        assert_eq!(
            take("/v1/messages?beta=true"),
            (Some("sub-1".into()), vec!["generic".into()])
        );
    }

    #[test]
    fn only_an_llm_keys_id_names_one() {
        let rules = session_rules();
        assert!(names_llm_key(&rules, "api-key"));
        assert!(names_llm_key(&rules, "sub-1"));
        assert!(!names_llm_key(&rules, "generic"));
        assert!(!names_llm_key(&rules, "unknown"));
    }

    #[test]
    fn choosable_keys_are_those_of_a_provider_with_two_or_more() {
        let rules = session_rules();
        let choosable: Vec<&str> = choosable_llm_keys(&rules)
            .iter()
            .map(|key| key.id.as_str())
            .collect();
        assert_eq!(choosable, ["sub-1", "api-key", "oa-1", "oa-2"]);

        let one_each = vec![
            key_rule("sub-1", "anthropic", true),
            key_rule("oa-1", "openai", true),
        ];
        assert!(choosable_llm_keys(&one_each).is_empty());
        assert_eq!(llm_keys(&one_each).len(), 2);
    }

    /// The list shown to the agent is the same whatever order the rules
    /// came in.
    #[test]
    fn the_keys_are_listed_in_one_order() {
        let mut rules = session_rules();
        let listed = |rules: &[InjectionRule]| -> Vec<String> {
            llm_keys(rules).iter().map(|key| key.id.clone()).collect()
        };
        let first = listed(&rules);
        assert_eq!(first, ["sub-1", "api-key", "oa-1", "oa-2"]);
        rules.reverse();
        assert_eq!(listed(&rules), first);
    }
}
