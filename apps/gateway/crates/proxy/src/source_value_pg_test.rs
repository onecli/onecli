//! A value read from a source reaches the request only where it is safe,
//! against REAL PostgreSQL: a session's source-backed key whose value could
//! reshape the URL (a path template or a path regex) or split a header
//! (a byte outside printable ASCII) puts nothing on the request.
//!
//! The source is a stand-in provider that answers every reference with the
//! value under test, so the scene runs the gateway's own path from the
//! session to the rules and their application, with no provider behind it.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy source_value_pg

use std::sync::Arc;

use async_trait::async_trait;
use crypto::Secret;
use external_source::{
    Connected, ExternalSourceService, InvalidRef, SourceError, SourceProvider, SourceRef,
    SourceStatus,
};
use sqlx::PgPool;

use crate::connect::PolicyEngineExt;
use crate::test_support::{
    engine_with_pepper, lists, org, reset_sessions, rule, session_row, test_pool, vault_profile,
    vault_profile_id, workspace, Listed,
};

const HOST: &str = "api.source-value.test";
const REF: &str = "op://Vault/Item/field";

/// Answers every reference with one fixed value.
struct FixedValue(&'static str);

#[async_trait]
impl SourceProvider for FixedValue {
    fn id(&self) -> &'static str {
        "onepassword"
    }
    fn parse_ref(&self, raw: &str) -> Result<SourceRef, InvalidRef> {
        external_source::onepassword::parse_ref(raw)
    }
    async fn connect(&self, _: &str, _: &serde_json::Value) -> Result<Connected, SourceError> {
        Err(SourceError::NotSupported)
    }
    async fn status(&self, _: &str) -> SourceStatus {
        SourceStatus::CONNECTED
    }
    async fn disconnect(&self, _: &str) {}
    async fn resolve(&self, _: &str, _: &SourceRef) -> Result<Secret, SourceError> {
        Ok(Secret::new(self.0))
    }
    fn forget_value(&self, _: &str, _: &SourceRef) {}
}

async fn reset(pool: &PgPool, prefix: &str) {
    reset_sessions(pool, prefix).await;
    let like = format!("{prefix}%");
    for sql in [
        "DELETE FROM policy_rule_targets WHERE rule_id LIKE $1",
        "DELETE FROM policy_rule_identities WHERE rule_id LIKE $1",
        "DELETE FROM policy_rules WHERE id LIKE $1",
        "DELETE FROM secrets WHERE id LIKE $1",
        "DELETE FROM access_profile_vaults WHERE vault_id LIKE $1",
        "DELETE FROM access_profiles WHERE id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

/// The CONNECT answer for [`HOST`] of a session that lists one key per
/// entry of `keys` (its secret type and `injection_config`), every key read
/// from `provider`. Key `n` is `{prefix}key{n}`, read from `{REF}{n}`.
async fn resolved(
    prefix: &str,
    keys: &[(&str, serde_json::Value)],
    provider: Arc<dyn SourceProvider>,
) -> Option<crate::connect::ConnectResponse> {
    let pool = test_pool().await?;
    reset(&pool, prefix).await;
    let (o, v, s) = (
        format!("{prefix}org"),
        format!("{prefix}v"),
        format!("{prefix}sess"),
    );
    org(&pool, &o).await;
    workspace(&pool, &v, &o).await;
    vault_profile(&pool, &v, &o).await;
    let token = session_row(&pool, &s, &v, &o).await;
    for (n, (secret_type, config)) in keys.iter().enumerate() {
        let key = format!("{prefix}key{n}");
        sqlx::query(
            "INSERT INTO secrets
               (id, scope, vault_id, name, type, value_source, source_ref, host_pattern,
                injection_config, updated_at)
             VALUES ($1, 'workspace', $2, $1, $6, 'onepassword', $3, $4, $5, now())",
        )
        .bind(&key)
        .bind(&v)
        .bind(format!("{REF}{n}"))
        .bind(HOST)
        .bind(config)
        .bind(secret_type)
        .execute(&pool)
        .await
        .unwrap();
        rule(
            &pool,
            &format!("{prefix}allow{n}"),
            &o,
            Some(&v),
            &vault_profile_id(&v),
            "allow",
            ("secret", &[("secret_id", &key)]),
        )
        .await;
        lists(&pool, &s, &o, Listed::Secret(&key)).await;
    }

    let mut engine = engine_with_pepper(&pool, std::time::Duration::from_secs(1));
    engine.sources = Arc::new(ExternalSourceService::new(vec![provider], pool.clone()));
    let session = engine.find_session(&token).await.expect("the session");
    let response = engine
        .resolve_uncached(&session, HOST)
        .await
        .expect("resolve");
    reset(&pool, prefix).await;
    Some(response)
}

/// What one request to `path` carries after the session's rules for
/// [`HOST`] are applied, when its one key's source answers `value`: the
/// number of injections, the path as sent, and the headers.
async fn sent(
    prefix: &str,
    injection_config: serde_json::Value,
    value: &'static str,
    path: &str,
) -> Option<(usize, String, hyper::HeaderMap)> {
    let response = resolved(
        prefix,
        &[("generic", injection_config)],
        Arc::new(FixedValue(value)),
    )
    .await?;
    let mut headers = hyper::HeaderMap::new();
    let mut request_path = path.to_string();
    let count =
        inject::apply_injections(&mut headers, &mut request_path, &response.injection_rules);
    Some((count, request_path, headers))
}

/// Answers only once `n` reads are in flight together: reads made one
/// after another never get there, and time out.
struct TogetherOnly(tokio::sync::Barrier);

#[async_trait]
impl SourceProvider for TogetherOnly {
    fn id(&self) -> &'static str {
        "onepassword"
    }
    fn parse_ref(&self, raw: &str) -> Result<SourceRef, InvalidRef> {
        external_source::onepassword::parse_ref(raw)
    }
    async fn connect(&self, _: &str, _: &serde_json::Value) -> Result<Connected, SourceError> {
        Err(SourceError::NotSupported)
    }
    async fn status(&self, _: &str) -> SourceStatus {
        SourceStatus::CONNECTED
    }
    async fn disconnect(&self, _: &str) {}
    async fn resolve(&self, _: &str, source_ref: &SourceRef) -> Result<Secret, SourceError> {
        tokio::time::timeout(std::time::Duration::from_secs(5), self.0.wait())
            .await
            .map_err(|_| SourceError::Unavailable)?;
        Ok(Secret::new(format!("v-{}", source_ref.as_str().len())))
    }
    fn forget_value(&self, _: &str, _: &SourceRef) {}
}

#[tokio::test]
async fn source_value_pg_the_keys_of_one_host_are_read_together() {
    let keys: Vec<_> = ["x-a", "x-b", "x-c"]
        .iter()
        .map(|h| ("generic", serde_json::json!({ "headerName": h })))
        .collect();
    let provider = Arc::new(TogetherOnly(tokio::sync::Barrier::new(keys.len())));
    let Some(response) = resolved("gwsv-tog-", &keys, provider).await else {
        return;
    };
    assert_eq!(response.injection_rules.len(), 3, "every read answered");
    assert_eq!(response.source_values.len(), 3);
    assert!(response.credential_unavailable.is_none());
}

#[tokio::test]
async fn source_value_pg_a_safe_value_is_injected() {
    let Some((count, path, headers)) = sent(
        "gwsv-ok-",
        serde_json::json!({ "pathTemplate": "/bot{value}" }),
        "123:abc",
        "/botPLACEHOLDER/getMe",
    )
    .await
    else {
        return;
    };
    assert_eq!(count, 1);
    assert_eq!(path, "/bot123:abc/getMe");
    assert!(headers.is_empty());

    let Some((count, _, headers)) = sent(
        "gwsv-okh-",
        serde_json::json!({ "headerName": "x-api-key" }),
        "sk-good_1",
        "/v1",
    )
    .await
    else {
        return;
    };
    assert_eq!(count, 1);
    assert_eq!(headers.get("x-api-key").unwrap(), "sk-good_1");
}

#[tokio::test]
async fn source_value_pg_a_value_that_would_reshape_the_path_puts_nothing_on_it() {
    let template = serde_json::json!({ "pathTemplate": "/bot{value}" });
    let regex = serde_json::json!({
        "pathRegex": "^/bot[^/]+",
        "pathReplacement": "/bot{value}",
    });
    for (n, (config, value)) in [
        (&template, "a/b"),
        (&template, "a?b"),
        (&template, "a#b"),
        (&template, "a%2fb"),
        (&regex, "a/b"),
        (&regex, "a?b"),
    ]
    .into_iter()
    .enumerate()
    {
        let prefix = format!("gwsv-p{n}-");
        let Some((count, path, headers)) =
            sent(&prefix, config.clone(), value, "/botPLACEHOLDER/getMe").await
        else {
            return;
        };
        assert_eq!(count, 0, "{config} {value}");
        assert_eq!(path, "/botPLACEHOLDER/getMe", "{config} {value}");
        assert!(headers.is_empty());
    }
}

#[tokio::test]
async fn source_value_pg_a_value_a_header_cannot_carry_is_never_injected() {
    let template = serde_json::json!({ "pathTemplate": "/bot{value}" });
    let header = serde_json::json!({ "headerName": "x-api-key" });
    for (n, (config, value)) in [
        (&header, "with space"),
        (&header, "line\nbreak"),
        (&header, "x\r\nx-forged: 1"),
        (&header, "tab\t"),
        (&header, "caf\u{e9}"),
        (&header, "del\u{7f}"),
        (&header, ""),
        // A space is refused before any path rule sees it.
        (&template, "a b"),
    ]
    .into_iter()
    .enumerate()
    {
        let prefix = format!("gwsv-h{n}-");
        let Some((count, path, headers)) =
            sent(&prefix, config.clone(), value, "/botPLACEHOLDER/getMe").await
        else {
            return;
        };
        assert_eq!(count, 0, "{value:?}");
        assert!(headers.is_empty(), "{value:?}");
        assert_eq!(path, "/botPLACEHOLDER/getMe", "{value:?}");
    }
}

/// Answers every reference with an Anthropic API key, but the one ending in
/// the index it holds, which it cannot read.
struct AllBut(Option<char>);

#[async_trait]
impl SourceProvider for AllBut {
    fn id(&self) -> &'static str {
        "onepassword"
    }
    fn parse_ref(&self, raw: &str) -> Result<SourceRef, InvalidRef> {
        external_source::onepassword::parse_ref(raw)
    }
    async fn connect(&self, _: &str, _: &serde_json::Value) -> Result<Connected, SourceError> {
        Err(SourceError::NotSupported)
    }
    async fn status(&self, _: &str) -> SourceStatus {
        SourceStatus::CONNECTED
    }
    async fn disconnect(&self, _: &str) {}
    async fn resolve(&self, _: &str, source_ref: &SourceRef) -> Result<Secret, SourceError> {
        let index = source_ref.as_str().chars().last();
        if index == self.0 {
            return Err(SourceError::Unavailable);
        }
        Ok(Secret::new(format!(
            "sk-ant-api03-key{}",
            index.unwrap_or('?')
        )))
    }
    fn forget_value(&self, _: &str, _: &SourceRef) {}
}

/// One key of the rules, as the tests read it: its id without the prefix,
/// whether it is its provider's default, and whether it could not be read.
type KeyTag = (String, bool, bool);

/// Two Anthropic keys of one session, `key0` the default (the lower id),
/// with key `unreadable` unreadable: the keys of the rules, sorted by id
/// (the pools are read with no `ORDER BY`).
async fn two_anthropic_keys(
    prefix: &str,
    unreadable: Option<char>,
) -> Option<(Vec<KeyTag>, crate::connect::ConnectResponse)> {
    let keys = [
        ("anthropic", serde_json::Value::Null),
        ("anthropic", serde_json::Value::Null),
    ];
    let response = resolved(prefix, &keys, Arc::new(AllBut(unreadable))).await?;
    let mut tags: Vec<KeyTag> = response
        .injection_rules
        .iter()
        .map(|rule| {
            let key = rule.llm.as_ref().expect("an LLM key");
            (
                key.id.trim_start_matches(prefix).to_string(),
                key.default,
                key.unavailable,
            )
        })
        .collect();
    tags.sort();
    Some((tags, response))
}

/// What one request naming `pin` (or none) goes with: the key ids it
/// carries, and the key it reports as unread.
fn one_request(
    prefix: &str,
    response: &crate::connect::ConnectResponse,
    pin: Option<&str>,
) -> (Vec<String>, Option<String>) {
    let pin = pin.map(|p| format!("{prefix}{p}"));
    let crate::connect::SecretSelection::Rules {
        rules, unavailable, ..
    } = crate::connect::select_secret_rules(
        response.injection_rules.clone(),
        &response.app_connections,
        HOST,
        Some("/v1/messages"),
        pin.as_deref(),
    )
    else {
        panic!("expected rules");
    };
    let (unavailable, skipped) = crate::connect::unread_for_request(
        response.credential_unavailable.clone(),
        response.credential_skipped,
        unavailable,
    );
    assert_eq!(skipped, unavailable.is_some());
    let strip = |id: &str| id.trim_start_matches(prefix).to_string();
    let carried = rules
        .iter()
        .filter_map(|rule| rule.llm.as_ref())
        .map(|key| strip(&key.id))
        .collect();
    (carried, unavailable.as_deref().map(strip))
}

#[tokio::test]
async fn source_value_pg_every_llm_key_is_a_rule_and_one_is_the_default() {
    let prefix = "gwsv-llm-";
    let Some((tags, response)) = two_anthropic_keys(prefix, None).await else {
        return;
    };
    assert_eq!(
        tags,
        [("key0".into(), true, false), ("key1".into(), false, false)]
    );
    assert!(response.credential_unavailable.is_none());
    assert!(!response.credential_skipped);
    assert_eq!(
        one_request(prefix, &response, None),
        (vec!["key0".into()], None)
    );
    assert_eq!(
        one_request(prefix, &response, Some("key1")),
        (vec!["key1".into()], None)
    );
}

/// The default that cannot be read is not replaced by the other key: a
/// request naming none carries no key and is answered as the default's. A
/// request naming the other key goes with it, untouched by the default.
#[tokio::test]
async fn source_value_pg_an_unreadable_default_is_not_replaced() {
    let prefix = "gwsv-llmd-";
    let Some((tags, response)) = two_anthropic_keys(prefix, Some('0')).await else {
        return;
    };
    assert_eq!(
        tags,
        [("key0".into(), true, true), ("key1".into(), false, false)]
    );
    assert!(response.credential_unavailable.is_none());
    assert!(!response.credential_skipped);
    assert_eq!(
        one_request(prefix, &response, None),
        (vec![], Some("key0".into()))
    );
    assert_eq!(
        one_request(prefix, &response, Some("key1")),
        (vec!["key1".into()], None)
    );
}

/// A named key that cannot be read is still the one the request chose: it
/// goes with no key and is answered as that key's, never with the default.
/// A request naming none is untouched by it.
#[tokio::test]
async fn source_value_pg_an_unreadable_named_key_is_not_replaced() {
    let prefix = "gwsv-llmp-";
    let Some((tags, response)) = two_anthropic_keys(prefix, Some('1')).await else {
        return;
    };
    assert_eq!(
        tags,
        [("key0".into(), true, false), ("key1".into(), false, true)]
    );
    assert!(response.credential_unavailable.is_none());
    assert!(!response.credential_skipped);
    assert_eq!(
        one_request(prefix, &response, None),
        (vec!["key0".into()], None)
    );
    assert_eq!(
        one_request(prefix, &response, Some("key1")),
        (vec![], Some("key1".into()))
    );
}
