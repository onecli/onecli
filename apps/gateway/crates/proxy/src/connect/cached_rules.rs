//! The JSON shape of injection rules inside a sealed cache entry.
//!
//! [`InjectionRule`] has no serde: its values are [`Secret`]s. This module is
//! the one place a rule's value becomes JSON again, and only so
//! [`super::sealed`] can encrypt it. The JSON never reaches the shared cache
//! in the clear.
//!
//! The shape is what the derived impls wrote before `Secret` (`action` tag,
//! snake case, `secret` left out when absent).

use common::service_ref::ServiceRef;
use inject::llm_choice::LlmKey;
use inject::secret_choice::SecretRef;
use inject::{Injection, InjectionRule, Secret};
use serde::{Deserialize, Serialize};

// Two mirror shapes, so no value is ever copied into a plain `String`: the
// write side borrows each value as `&str` straight out of its `Secret`, and
// the read side deserializes straight into `Secret`. The JSON text itself is
// held in `Zeroizing` by the caller.

#[derive(Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
#[allow(clippy::enum_variant_names)]
enum WireOut<'a> {
    SetHeader {
        name: &'a str,
        value: &'a str,
    },
    RemoveHeader {
        name: &'a str,
    },
    AddHeaderItem {
        name: &'a str,
        item: &'a str,
    },
    SetParam {
        name: &'a str,
        value: &'a str,
    },
    SetPath {
        template: &'a str,
        value: &'a str,
    },
    ReplacePathRegex {
        pattern: &'a str,
        replacement: &'a str,
        value: &'a str,
    },
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
#[allow(clippy::enum_variant_names)]
enum WireIn {
    SetHeader {
        name: String,
        value: Secret,
    },
    RemoveHeader {
        name: String,
    },
    AddHeaderItem {
        name: String,
        item: String,
    },
    SetParam {
        name: String,
        value: Secret,
    },
    SetPath {
        template: String,
        value: Secret,
    },
    ReplacePathRegex {
        pattern: String,
        replacement: String,
        value: Secret,
    },
}

#[derive(Serialize)]
struct RuleOut<'a> {
    path_pattern: &'a str,
    injections: Vec<WireOut<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    secret: Option<&'a SecretRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    llm: Option<&'a LlmKey>,
    #[serde(skip_serializing_if = "Option::is_none")]
    service: Option<&'a ServiceRef>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    allow_plain_http: bool,
}

#[derive(Deserialize)]
struct RuleIn {
    path_pattern: String,
    injections: Vec<WireIn>,
    #[serde(default)]
    secret: Option<SecretRef>,
    #[serde(default)]
    llm: Option<LlmKey>,
    #[serde(default)]
    service: Option<ServiceRef>,
    /// Absent on an entry sealed before the field existed: reads as off,
    /// which refuses.
    #[serde(default)]
    allow_plain_http: bool,
}

/// The one place a rule value is read, to be written into the sealed JSON.
fn v(s: &Secret) -> &str {
    s.expose()
}

fn to_wire(injection: &Injection) -> WireOut<'_> {
    match injection {
        Injection::SetHeader { name, value } => WireOut::SetHeader {
            name,
            value: v(value),
        },
        Injection::RemoveHeader { name } => WireOut::RemoveHeader { name },
        Injection::AddHeaderItem { name, item } => WireOut::AddHeaderItem { name, item },
        Injection::SetParam { name, value } => WireOut::SetParam {
            name,
            value: v(value),
        },
        Injection::SetPath { template, value } => WireOut::SetPath {
            template,
            value: v(value),
        },
        Injection::ReplacePathRegex {
            pattern,
            replacement,
            value,
        } => WireOut::ReplacePathRegex {
            pattern,
            replacement,
            value: v(value),
        },
    }
}

fn from_wire(injection: WireIn) -> Injection {
    match injection {
        WireIn::SetHeader { name, value } => Injection::SetHeader { name, value },
        WireIn::RemoveHeader { name } => Injection::RemoveHeader { name },
        WireIn::AddHeaderItem { name, item } => Injection::AddHeaderItem { name, item },
        WireIn::SetParam { name, value } => Injection::SetParam { name, value },
        WireIn::SetPath { template, value } => Injection::SetPath { template, value },
        WireIn::ReplacePathRegex {
            pattern,
            replacement,
            value,
        } => Injection::ReplacePathRegex {
            pattern,
            replacement,
            value,
        },
    }
}

/// The rules as JSON, for sealing.
pub(super) fn to_json(rules: &[InjectionRule]) -> serde_json::Result<String> {
    let wire: Vec<RuleOut<'_>> = rules
        .iter()
        .map(|rule| RuleOut {
            path_pattern: &rule.path_pattern,
            injections: rule.injections.iter().map(to_wire).collect(),
            secret: rule.secret.as_ref(),
            llm: rule.llm.as_ref(),
            service: rule.service.as_ref(),
            allow_plain_http: rule.allow_plain_http,
        })
        .collect();
    serde_json::to_string(&wire)
}

/// Rules back from opened JSON.
pub(super) fn from_json(json: &str) -> serde_json::Result<Vec<InjectionRule>> {
    let wire: Vec<RuleIn> = serde_json::from_str(json)?;
    Ok(wire
        .into_iter()
        .map(|rule| InjectionRule {
            path_pattern: rule.path_pattern,
            injections: rule.injections.into_iter().map(from_wire).collect(),
            secret: rule.secret,
            llm: rule.llm,
            service: rule.service,
            allow_plain_http: rule.allow_plain_http,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_json_shape_is_unchanged() {
        // Written by the derived impls before `Secret`, kept byte for byte.
        let old = r#"[{"path_pattern":"*","injections":[{"action":"set_header","name":"authorization","value":"Bearer t"},{"action":"remove_header","name":"x-api-key"}]}]"#;
        let rules = from_json(old).expect("parse");
        assert_eq!(rules[0].injections.len(), 2);
        assert!(rules[0].secret.is_none());
        assert!(rules[0].service.is_none());
        assert_eq!(to_json(&rules).expect("write"), old);
    }

    #[test]
    fn a_service_ref_survives_the_round_trip() {
        let rules = vec![InjectionRule {
            path_pattern: "*".into(),
            injections: vec![Injection::RemoveHeader {
                name: "x-api-key".into(),
            }],
            secret: None,
            llm: None,
            service: Some(ServiceRef::app_connection("conn_1").at(2)),
            allow_plain_http: false,
        }];
        let json = to_json(&rules).expect("write");
        assert!(
            json.contains(r#""service":{"id":"conn_1","kind":"app_connection","version":2}"#),
            "{json}"
        );
        assert_eq!(from_json(&json).expect("parse"), rules);
    }

    /// The setting rides the sealed rules, and an entry sealed before it
    /// existed reads as off (refuses) instead of failing to parse.
    #[test]
    fn allow_plain_http_survives_and_defaults_off() {
        let mut rules = from_json(r#"[{"path_pattern":"*","injections":[]}]"#).expect("parse");
        assert!(!rules[0].allow_plain_http);
        rules[0].allow_plain_http = true;
        let json = to_json(&rules).expect("write");
        assert!(json.contains(r#""allow_plain_http":true"#), "{json}");
        assert_eq!(from_json(&json).expect("parse"), rules);
    }

    /// An Anthropic OAuth rule keeps its beta flag through the cache.
    #[test]
    fn a_header_item_survives_the_round_trip() {
        let rules = vec![InjectionRule {
            path_pattern: "*".into(),
            injections: vec![Injection::AddHeaderItem {
                name: "anthropic-beta".into(),
                item: "oauth-2025-04-20".into(),
            }],
            secret: None,
            llm: None,
            service: None,
            allow_plain_http: false,
        }];
        let json = to_json(&rules).expect("write");
        assert!(
            json.contains(
                r#"{"action":"add_header_item","name":"anthropic-beta","item":"oauth-2025-04-20"}"#
            ),
            "{json}"
        );
        assert_eq!(from_json(&json).expect("parse"), rules);
    }

    /// An LLM key keeps its tag through the cache, its mark of a value that
    /// could not be read and its value's version included: without them,
    /// every key of the provider would go on every request, a request
    /// choosing the unread key would get another one, and a refused sign-in
    /// would rest the next value too.
    #[test]
    fn an_llm_key_survives_the_round_trip() {
        let rules = vec![InjectionRule {
            path_pattern: "*".into(),
            injections: Vec::new(),
            secret: None,
            llm: Some(LlmKey {
                id: "sec_2".into(),
                name: "Second subscription".into(),
                provider: "anthropic".into(),
                rank: 1,
                subscription: true,
                unavailable: true,
                version: 3,
                deferred: false,
            }),
            service: Some(ServiceRef::secret("sec_2")),
            allow_plain_http: false,
        }];
        let json = to_json(&rules).expect("write");
        assert!(
            json.contains(
                r#""llm":{"id":"sec_2","name":"Second subscription","provider":"anthropic","rank":1,"subscription":true,"unavailable":true,"version":3}"#
            ),
            "{json}"
        );
        assert_eq!(from_json(&json).expect("parse"), rules);
    }

    /// So does the mark of a value not read yet: without it, a request that
    /// names that key would find a key read, and go with no credential
    /// instead of being resolved again with it read.
    #[test]
    fn a_key_not_read_yet_keeps_its_mark_through_the_cache() {
        let rules = vec![InjectionRule {
            path_pattern: "*".into(),
            injections: Vec::new(),
            secret: None,
            llm: Some(LlmKey {
                id: "sec_3".into(),
                name: "Second OpenAI key".into(),
                provider: "openai".into(),
                rank: 1,
                subscription: false,
                unavailable: false,
                version: 2,
                deferred: true,
            }),
            service: Some(ServiceRef::secret("sec_3")),
            allow_plain_http: false,
        }];
        let json = to_json(&rules).expect("write");
        assert!(json.contains(r#""deferred":true"#), "{json}");
        assert_eq!(from_json(&json).expect("parse"), rules);
    }
}
