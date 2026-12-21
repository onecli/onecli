//! Per-request choice among a session's LLM keys of one provider.
//!
//! A session can hold several keys of one LLM provider for a host: two
//! Claude subscriptions and an Anthropic API key, say. Every one of them
//! becomes a rule, tagged with its [`LlmKey`] and its rank among its
//! provider's keys ([`crate::secret_inject::llm_key`]). For each request:
//!
//! - a request that names a key with `x-onecli-service-id` (or a proxy
//!   username `service-<id>`) goes with exactly that key, and is never moved
//!   to another;
//! - otherwise, for a provider whose keys do not chain (OpenAI), the key
//!   ranked first goes on;
//! - otherwise the provider's keys form a chain (Anthropic): the first key
//!   in rank order that can be read, serves the request's path and is not
//!   resting goes on, and the keys after it ride along as the fallbacks the
//!   request may move to when the key is refused for its own reason
//!   (`proxy::llm_chain`). When every key rests, the one that wakes first
//!   goes on, so the agent gets the provider's own answer.
//!
//! Keys of other providers, and every rule that is not an LLM key, are
//! untouched.
//!
//! A key whose value could not be read stays among the rules, with no
//! credential and marked [`LlmKey::unavailable`]. A chain passes over it. A
//! request left with no readable key of its provider (it named the
//! unreadable key, or none of the provider's keys can be read) goes without
//! one, never with another provider's, and is told why
//! ([`take_unavailable`]).
//!
//! A key a request goes with only when it names it
//! ([`LlmKey::only_when_named`]) that comes from a secret manager is read
//! only for a request that names it, and stays among the rules until then
//! with no credential, marked [`LlmKey::deferred`]. Every key of a chain is
//! read: a request that names none may go with any of them.

use std::collections::HashMap;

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
    /// Its place among its provider's keys of the session on this host, 0
    /// first: the vault's order, then subscriptions before API keys, the
    /// vault's own before a shared one, then the id.
    pub rank: u16,
    /// A subscription sign-in (`metadata.authMode` oauth), not a metered API
    /// key. Tells a plan's used-up window from a request the plan refuses.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub subscription: bool,
    /// Its value could not be read (a decrypt failure, a secret manager out
    /// of reach): the rule carries no credential.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unavailable: bool,
    /// The version of the value the rule carries
    /// ([`db::SecretRow::current_version`]). A refusal of its sign-in holds
    /// for this value only (`proxy::llm_chain`).
    #[serde(default)]
    pub version: i32,
    /// Its value was not read: a key a request goes with only when it names
    /// it ([`LlmKey::only_when_named`]) that comes from a secret manager is
    /// read only for a request that names it, so a request that does not
    /// never waits on that read. The rule carries no credential. A request
    /// that names it resolves again with it read
    /// (`proxy::connect::resolve_from_cache_naming`), and one that gets it
    /// chosen anyway goes as for an unavailable key.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deferred: bool,
}

impl LlmKey {
    /// Whether its provider's keys form a chain
    /// ([`crate::secret_inject::llm_provider_chains`]).
    #[must_use]
    pub fn chains(&self) -> bool {
        crate::secret_inject::llm_provider_chains(&self.provider)
    }

    /// Whether a request goes with this key only when it names it: one not
    /// first among its provider's keys, of a provider whose keys do not
    /// chain. A key of a chain may serve a request that names none (it
    /// heads the chain while the keys before it rest, or the request moves
    /// to it), so it is never one.
    #[must_use]
    pub fn only_when_named(&self) -> bool {
        self.rank != 0 && !self.chains()
    }

    /// Whether the rule carries no credential: its value could not be
    /// read, or was not read.
    #[must_use]
    pub fn unread(&self) -> bool {
        self.unavailable || self.deferred
    }
}

impl InjectionRule {
    /// Whether this rule may put a credential on a request that names no
    /// key: every rule but an LLM key whose value could not be read, or was
    /// not, or one that is not first of a provider whose keys do not chain.
    #[must_use]
    pub fn injects_unpinned(&self) -> bool {
        self.llm
            .as_ref()
            .is_none_or(|key| !key.unread() && (key.rank == 0 || key.chains()))
    }
}

/// The keys resting now, by id, each with when it wakes (milliseconds since
/// the epoch). Read per request (`proxy::llm_chain::rests`): an entry is
/// there only while its key rests.
pub type Rests = HashMap<String, u64>;

/// The rules one request goes with, and the keys it may move to.
#[derive(Debug, Default)]
pub struct LlmChoice {
    /// Of each provider's LLM keys, the one that goes on (see the module
    /// doc). Every other rule is kept, in order.
    pub rules: Vec<InjectionRule>,
    /// The keys after the one that went on, of a provider whose keys chain,
    /// in rank order: each can be read, serves the request's path, and is
    /// not resting. Empty for a request that named a key.
    pub fallbacks: Vec<InjectionRule>,
}

/// Choose the LLM keys one request to `request_path` goes with (see the
/// module doc). `pin` is the key the request names, if any; `rests` the keys
/// resting now.
#[must_use]
pub fn choose_llm_keys(
    rules: Vec<InjectionRule>,
    pin: Option<&str>,
    request_path: &str,
    rests: &Rests,
) -> LlmChoice {
    let pinned_provider = pin.and_then(|pin| {
        rules
            .iter()
            .filter_map(|rule| rule.llm.as_ref())
            .find(|key| key.id == pin)
            .map(|key| key.provider.clone())
    });
    let heads = chain_heads(&rules, pinned_provider.as_deref(), request_path, rests);

    let mut choice = LlmChoice::default();
    for rule in rules {
        let Some(key) = &rule.llm else {
            choice.rules.push(rule);
            continue;
        };
        if pinned_provider.as_deref() == Some(key.provider.as_str()) {
            if pin == Some(key.id.as_str()) {
                choice.rules.push(rule);
            }
        } else if !key.chains() {
            if key.rank == 0 {
                choice.rules.push(rule);
            }
        } else if let Some(head) = heads.get(&key.provider) {
            if *head == key.id {
                choice.rules.push(rule);
            } else if in_chain(&rule, request_path) && !rests.contains_key(&key.id) {
                choice.fallbacks.push(rule);
            }
        } else {
            // No key of the provider can serve this request: every one
            // stays, so the request is told which could not be read.
            choice.rules.push(rule);
        }
    }
    choice
        .fallbacks
        .sort_by_key(|rule| rule.llm.as_ref().map_or(u16::MAX, |key| key.rank));
    choice
}

/// Whether `rule`, an LLM key, can serve a request to `request_path`: its
/// value was read and its rule covers the path.
fn in_chain(rule: &InjectionRule, request_path: &str) -> bool {
    rule.llm.as_ref().is_some_and(|key| !key.unread())
        && crate::path_matches(request_path, &rule.path_pattern)
}

/// For each provider whose keys chain and that the request did not name a
/// key of, the id of the key that goes on: the first in rank order that is
/// not resting, else the one that wakes first. A provider with no key that
/// can serve the request has none.
fn chain_heads(
    rules: &[InjectionRule],
    pinned_provider: Option<&str>,
    request_path: &str,
    rests: &Rests,
) -> HashMap<String, String> {
    let mut members: Vec<&LlmKey> = rules
        .iter()
        .filter(|rule| in_chain(rule, request_path))
        .filter_map(|rule| rule.llm.as_ref())
        .filter(|key| key.chains() && pinned_provider != Some(key.provider.as_str()))
        .collect();
    // Awake keys first, by rank; then the resting ones, the first to wake
    // first. The first of each provider is its head.
    members.sort_by_key(|key| (rests.get(&key.id).copied().unwrap_or(0), key.rank));
    let mut heads = HashMap::new();
    for key in members {
        heads
            .entry(key.provider.clone())
            .or_insert_with(|| key.id.clone());
    }
    heads
}

/// Whether `id` names an LLM key among `rules`.
#[must_use]
pub fn names_llm_key(rules: &[InjectionRule], id: &str) -> bool {
    rules
        .iter()
        .any(|rule| rule.llm.as_ref().is_some_and(|key| key.id == id))
}

/// Takes the keys whose value could not be read, or was not, out of the
/// rules one request to `request_path` goes with ([`choose_llm_keys`]'s
/// answer), and returns the id of the first one, by rank, whose rule serves
/// that path.
/// The request then goes without a key of that provider, and an upstream
/// auth failure is answered `credential_unavailable`, naming it. A key
/// scoped to other paths would put nothing on this request, so it is not
/// reported.
pub fn take_unavailable(rules: &mut Vec<InjectionRule>, request_path: &str) -> Option<String> {
    let id = rules
        .iter()
        .filter(|rule| crate::path_matches(request_path, &rule.path_pattern))
        .filter_map(|rule| rule.llm.as_ref())
        .filter(|key| key.unread())
        .min_by_key(|key| key.rank)
        .map(|key| key.id.clone());
    rules.retain(|rule| !rule.llm.as_ref().is_some_and(LlmKey::unread));
    id
}

/// Whether `named` names, among `rules`, an LLM key whose value was not
/// read: the rules must be built again with it read before a request that
/// names it goes.
#[must_use]
pub fn names_deferred_llm_key(rules: &[InjectionRule], named: &[&str]) -> bool {
    rules
        .iter()
        .filter_map(|rule| rule.llm.as_ref())
        .any(|key| key.deferred && named.contains(&key.id.as_str()))
}

/// Fills `rules`, built again to read a key a request named, with the keys
/// the answer cached for the same session and host (`kept`, read as `rules`
/// are stored, so a flush since took it away) had read: a key
/// `rules` left unread takes `kept`'s credential for it when `kept` read
/// it, at the same version of its value. A key is never added: one that is
/// not in `rules` (taken out of the session since) stays out, and a value
/// that changed since is read again by the next request that names it.
/// Returns the ids of the keys it filled. So a request that names another
/// key never waits on the keys already read, even on a gateway whose own
/// value cache has not seen them.
pub fn keep_read_keys(rules: &mut [InjectionRule], kept: &[InjectionRule]) -> Vec<String> {
    let mut filled = Vec::new();
    for rule in rules.iter_mut() {
        let Some(key) = rule.llm.as_mut().filter(|key| key.deferred) else {
            continue;
        };
        let Some(read) = kept.iter().find(|other| {
            other.llm.as_ref().is_some_and(|other| {
                other.id == key.id && other.version == key.version && !other.deferred
            })
        }) else {
            continue;
        };
        key.deferred = false;
        key.unavailable = read.llm.as_ref().is_some_and(|other| other.unavailable);
        rule.injections.clone_from(&read.injections);
        filled.push(key.id.clone());
    }
    filled
}

/// The LLM keys among `rules`, once each: by provider, then by rank. Rules
/// come in no fixed order (the pools are read with no `ORDER BY`), and the
/// agent is shown this list, so it is sorted here.
#[must_use]
pub fn llm_keys(rules: &[InjectionRule]) -> Vec<&LlmKey> {
    let mut keys: Vec<&LlmKey> = Vec::new();
    for key in rules.iter().filter_map(|rule| rule.llm.as_ref()) {
        if !keys.iter().any(|known| known.id == key.id) {
            keys.push(key);
        }
    }
    keys.sort_by(|a, b| (&a.provider, a.rank, &a.id).cmp(&(&b.provider, b.rank, &b.id)));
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

    fn key_rule(id: &str, provider: &str, rank: u16) -> InjectionRule {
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
                rank,
                subscription: false,
                unavailable: false,
                version: 0,
                deferred: false,
            }),
            service: Some(common::service_ref::ServiceRef::secret(id)),
            allow_plain_http: false,
        }
    }

    fn other_rule() -> InjectionRule {
        InjectionRule {
            llm: None,
            ..key_rule("generic", "-", 0)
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

    /// Three Anthropic keys (they chain), a custom secret and two OpenAI
    /// keys (they do not chain). Not in rank order, as the pools come.
    fn session_rules() -> Vec<InjectionRule> {
        vec![
            key_rule("api-key", "anthropic", 2),
            key_rule("sub-1", "anthropic", 0),
            other_rule(),
            key_rule("oa-1", "openai", 0),
            key_rule("sub-2", "anthropic", 1),
            key_rule("oa-2", "openai", 1),
        ]
    }

    fn choose(pin: Option<&str>, rests: &Rests) -> (Vec<String>, Vec<String>) {
        let choice = choose_llm_keys(session_rules(), pin, "/v1/messages", rests);
        (ids(&choice.rules), ids(&choice.fallbacks))
    }

    fn resting(keys: &[(&str, u64)]) -> Rests {
        keys.iter()
            .map(|(id, wakes)| (id.to_string(), *wakes))
            .collect()
    }

    #[test]
    fn no_pin_takes_the_chain_head_and_keeps_the_rest_as_fallbacks() {
        assert_eq!(
            choose(None, &Rests::new()),
            (
                vec!["sub-1".into(), "generic".into(), "oa-1".into()],
                vec!["sub-2".into(), "api-key".into()]
            )
        );
    }

    #[test]
    fn a_resting_key_is_passed_over() {
        let (rules, fallbacks) = choose(None, &resting(&[("sub-1", 9)]));
        assert_eq!(rules, ["generic", "oa-1", "sub-2"]);
        assert_eq!(fallbacks, ["api-key"]);
    }

    /// Every key rests: the one that wakes first goes on, so the agent gets
    /// the provider's own answer rather than none, and nothing is left to
    /// move to.
    #[test]
    fn when_every_key_rests_the_first_to_wake_goes_on() {
        let rests = resting(&[("sub-1", 50), ("sub-2", 90), ("api-key", 20)]);
        let (rules, fallbacks) = choose(None, &rests);
        assert_eq!(rules, ["api-key", "generic", "oa-1"]);
        assert!(fallbacks.is_empty());
    }

    #[test]
    fn a_pin_goes_alone_and_never_moves() {
        assert_eq!(
            choose(Some("api-key"), &Rests::new()),
            (
                vec!["api-key".into(), "generic".into(), "oa-1".into()],
                vec![]
            )
        );
        // Even a resting key, when named.
        assert_eq!(
            choose(Some("sub-1"), &resting(&[("sub-1", 9)])),
            (
                vec!["sub-1".into(), "generic".into(), "oa-1".into()],
                vec![]
            )
        );
        // A pin of the other provider leaves the chain as it is.
        assert_eq!(
            choose(Some("oa-2"), &Rests::new()),
            (
                vec!["sub-1".into(), "generic".into(), "oa-2".into()],
                vec!["sub-2".into(), "api-key".into()]
            )
        );
    }

    #[test]
    fn a_pin_naming_no_llm_key_changes_nothing() {
        for pin in ["generic", "conn_1"] {
            assert_eq!(
                choose(Some(pin), &Rests::new()),
                choose(None, &Rests::new())
            );
        }
    }

    /// A key whose value could not be read: no credential, and marked.
    fn unreadable(id: &str, provider: &str, rank: u16) -> InjectionRule {
        let mut rule = key_rule(id, provider, rank);
        rule.injections.clear();
        if let Some(key) = rule.llm.as_mut() {
            key.unavailable = true;
        }
        rule
    }

    /// A key whose value was not read, as no request had named it.
    fn unread(id: &str, provider: &str, rank: u16) -> InjectionRule {
        let mut rule = key_rule(id, provider, rank);
        rule.injections.clear();
        if let Some(key) = rule.llm.as_mut() {
            key.deferred = true;
        }
        rule
    }

    /// A key is left unread only where a request goes with it just when it
    /// names it: after the first, of a provider whose keys do not chain.
    /// Every key of a chain may serve a request that names none.
    #[test]
    fn only_a_key_used_when_named_waits_for_its_name() {
        let only = |id: &str, provider: &str, rank: u16| {
            key_rule(id, provider, rank)
                .llm
                .is_some_and(|key| key.only_when_named())
        };
        assert!(!only("oa-1", "openai", 0));
        assert!(only("oa-2", "openai", 1));
        assert!(!only("sub-1", "anthropic", 0));
        assert!(!only("sub-2", "anthropic", 1));
    }

    /// A key not read yet is found by the request that names it, and is
    /// never sent: chosen anyway, it goes as an unreadable key does.
    #[test]
    fn a_key_not_read_yet_is_found_by_its_name_and_never_sent() {
        let rules = vec![
            key_rule("oa-1", "openai", 0),
            unread("oa-2", "openai", 1),
            other_rule(),
        ];
        assert!(names_deferred_llm_key(&rules, &["oa-2"]));
        assert!(!names_deferred_llm_key(&rules, &["oa-1", "generic"]));
        assert!(!names_deferred_llm_key(&rules, &[]));
        assert!(!rules[1].injects_unpinned());

        assert_eq!(
            take(rules.clone(), None, "/v1/responses"),
            (None, vec!["oa-1".into(), "generic".into()], vec![])
        );
        assert_eq!(
            take(rules, Some("oa-2"), "/v1/responses"),
            (Some("oa-2".into()), vec!["generic".into()], vec![])
        );
    }

    /// A key a cached answer read fills the same key left unread in rules
    /// built again, at the same version of its value only, and a key the
    /// rules no longer hold is never added.
    #[test]
    fn rules_built_again_keep_the_keys_the_cached_answer_read() {
        let kept = vec![
            key_rule("oa-1", "openai", 0),
            key_rule("oa-2", "openai", 1),
            unread("oa-3", "openai", 2),
            key_rule("oa-4", "openai", 3),
            key_rule("gone", "openai", 4),
        ];
        let mut changed = unread("oa-4", "openai", 3);
        if let Some(key) = changed.llm.as_mut() {
            key.version = 7;
        }
        let mut rules = vec![
            key_rule("oa-1", "openai", 0),
            unread("oa-2", "openai", 1),
            key_rule("oa-3", "openai", 2),
            changed,
        ];
        assert_eq!(keep_read_keys(&mut rules, &kept), ["oa-2"]);
        assert_eq!(rules[1], kept[1], "oa-2 as the cached answer read it");
        assert_eq!(rules[2], key_rule("oa-3", "openai", 2), "read here");
        assert!(
            rules[3].llm.as_ref().is_some_and(|key| key.deferred),
            "a value that changed is not taken from the cached answer"
        );
        assert_eq!(rules.len(), 4, "nothing added");
    }

    #[test]
    fn a_key_goes_on_unpinned_when_read_and_first_or_chained() {
        let rules = session_rules();
        assert!(rules.iter().all(|rule| rule.llm.as_ref().is_none_or(|key| {
            rule.injects_unpinned() == (key.provider == "anthropic" || key.rank == 0)
        })));
        assert!(!unreadable("sub-1", "anthropic", 0).injects_unpinned());
        assert!(!unreadable("oa-1", "openai", 0).injects_unpinned());
    }

    fn take(
        rules: Vec<InjectionRule>,
        pin: Option<&str>,
        path: &str,
    ) -> (Option<String>, Vec<String>, Vec<String>) {
        let mut choice = choose_llm_keys(rules, pin, path, &Rests::new());
        let unread = take_unavailable(&mut choice.rules, path);
        (unread, ids(&choice.rules), ids(&choice.fallbacks))
    }

    /// The chain passes over a key that could not be read, and says nothing:
    /// the request is served by a key that can.
    #[test]
    fn the_chain_passes_over_a_key_that_could_not_be_read() {
        let rules = vec![
            unreadable("sub-1", "anthropic", 0),
            key_rule("sub-2", "anthropic", 1),
            unreadable("api-key", "anthropic", 2),
            other_rule(),
        ];
        assert_eq!(
            take(rules, None, "/v1/messages"),
            (None, vec!["sub-2".into(), "generic".into()], vec![])
        );
    }

    /// No key of the chain can be read: the request goes without one, and
    /// the first by rank is named.
    #[test]
    fn a_chain_with_no_readable_key_names_the_first() {
        let rules = vec![
            unreadable("api-key", "anthropic", 1),
            unreadable("sub-1", "anthropic", 0),
            other_rule(),
        ];
        assert_eq!(
            take(rules, None, "/v1/messages"),
            (Some("sub-1".into()), vec!["generic".into()], vec![])
        );
    }

    /// A named key that could not be read leaves the request with no key of
    /// its provider, never with another one, and is named.
    #[test]
    fn a_named_key_that_could_not_be_read_is_named() {
        let rules = vec![
            key_rule("sub-1", "anthropic", 0),
            unreadable("api-key", "anthropic", 1),
            other_rule(),
        ];
        assert_eq!(
            take(rules, Some("api-key"), "/v1/messages"),
            (Some("api-key".into()), vec!["generic".into()], vec![])
        );
    }

    /// A provider that does not chain keeps its first key, readable or not.
    #[test]
    fn an_unchained_first_key_that_could_not_be_read_is_named() {
        let rules = vec![
            unreadable("oa-1", "openai", 0),
            key_rule("oa-2", "openai", 1),
        ];
        assert_eq!(
            take(rules, None, "/v1/responses"),
            (Some("oa-1".into()), vec![], vec![])
        );
    }

    /// A key scoped to other paths would put nothing on this request: it is
    /// neither a fallback nor reported.
    #[test]
    fn a_key_for_other_paths_is_neither_moved_to_nor_reported() {
        let scoped = |rule: InjectionRule| InjectionRule {
            path_pattern: "/v1/*".to_string(),
            ..rule
        };
        let rules = vec![
            scoped(unreadable("sub-1", "anthropic", 0)),
            key_rule("sub-2", "anthropic", 1),
            scoped(key_rule("api-key", "anthropic", 2)),
            other_rule(),
        ];
        assert_eq!(
            take(rules.clone(), None, "/health"),
            (None, vec!["sub-2".into(), "generic".into()], vec![])
        );
        assert_eq!(
            take(rules, None, "/v1/messages"),
            (
                None,
                vec!["sub-2".into(), "generic".into()],
                vec!["api-key".into()]
            )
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
        assert_eq!(choosable, ["sub-1", "sub-2", "api-key", "oa-1", "oa-2"]);

        let one_each = vec![
            key_rule("sub-1", "anthropic", 0),
            key_rule("oa-1", "openai", 0),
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
        assert_eq!(first, ["sub-1", "sub-2", "api-key", "oa-1", "oa-2"]);
        rules.reverse();
        assert_eq!(listed(&rules), first);
    }
}
