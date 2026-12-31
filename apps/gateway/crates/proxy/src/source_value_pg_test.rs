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
    Connected, ExternalSourceService, InvalidRef, SourceEntry, SourceError, SourceProvider,
    SourceRef, SourceStatus,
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
        Err(SourceError::Rejected)
    }
    async fn status(&self, _: &str) -> SourceStatus {
        SourceStatus::CONNECTED
    }
    async fn disconnect(&self, _: &str) {}
    async fn resolve(&self, _: &str, _: &SourceRef) -> Result<Secret, SourceError> {
        Ok(Secret::new(self.0))
    }
    fn forget_value(&self, _: &str, _: &SourceRef) {}
    async fn entries(&self, _: &str, _: Option<&str>) -> Result<Arc<[SourceEntry]>, SourceError> {
        Err(SourceError::Unavailable)
    }
}

async fn reset(pool: &PgPool, prefix: &str) {
    reset_sessions(pool, prefix).await;
    let like = format!("{prefix}%");
    for sql in [
        "DELETE FROM external_sources WHERE id LIKE $1",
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
/// `order` places keys in the vault's order of its LLM keys, as `(n,
/// position)`; another vault of the organization places them the other way
/// round, which must not apply.
async fn resolved(
    prefix: &str,
    keys: &[(&str, serde_json::Value)],
    order: &[(usize, i32)],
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
    let other = format!("{prefix}v-other");
    workspace(&pool, &other, &o).await;
    for &(n, position) in order {
        for (vault, position) in [(&v, position), (&other, -position)] {
            sqlx::query(
                "INSERT INTO vault_llm_key_order (organization_id, vault_id, secret_id, position)
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(&o)
            .bind(vault)
            .bind(format!("{prefix}key{n}"))
            .bind(position)
            .execute(&pool)
            .await
            .unwrap();
        }
    }

    let mut engine = engine_with_pepper(&pool, std::time::Duration::from_secs(1));
    engine.sources = Arc::new(ExternalSourceService::new(vec![provider], pool.clone()));
    let session = engine.find_session(&token).await.expect("the session");
    let response = engine
        .resolve_naming(&session, HOST, &[])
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
        &[],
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
        Err(SourceError::Rejected)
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
    async fn entries(&self, _: &str, _: Option<&str>) -> Result<Arc<[SourceEntry]>, SourceError> {
        Err(SourceError::Unavailable)
    }
}

#[tokio::test]
async fn source_value_pg_the_keys_of_one_host_are_read_together() {
    let keys: Vec<_> = ["x-a", "x-b", "x-c"]
        .iter()
        .map(|h| ("generic", serde_json::json!({ "headerName": h })))
        .collect();
    let provider = Arc::new(TogetherOnly(tokio::sync::Barrier::new(keys.len())));
    let Some(response) = resolved("gwsv-tog-", &keys, &[], provider).await else {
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
        Err(SourceError::Rejected)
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
    async fn entries(&self, _: &str, _: Option<&str>) -> Result<Arc<[SourceEntry]>, SourceError> {
        Err(SourceError::Unavailable)
    }
}

/// One key of the rules, as the tests read it: its id without the prefix,
/// its rank among its provider's keys, and whether it could not be read.
type KeyTag = (String, u16, bool);

/// Two Anthropic keys of one session, placed by `order` (else `key0`
/// ranks first, the lower id), with key `unreadable` unreadable: the keys
/// of the rules, sorted by id (the pools are read with no `ORDER BY`).
async fn two_anthropic_keys(
    prefix: &str,
    order: &[(usize, i32)],
    unreadable: Option<char>,
) -> Option<(Vec<KeyTag>, crate::connect::ConnectResponse)> {
    let keys = [
        ("anthropic", serde_json::Value::Null),
        ("anthropic", serde_json::Value::Null),
    ];
    let response = resolved(prefix, &keys, order, Arc::new(AllBut(unreadable))).await?;
    let mut tags: Vec<KeyTag> = response
        .injection_rules
        .iter()
        .map(|rule| {
            let key = rule.llm.as_ref().expect("an LLM key");
            (
                key.id.trim_start_matches(prefix).to_string(),
                key.rank,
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
        &inject::llm_choice::Rests::new(),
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
async fn source_value_pg_every_llm_key_is_a_rule_with_its_rank() {
    let prefix = "gwsv-llm-";
    let Some((tags, response)) = two_anthropic_keys(prefix, &[], None).await else {
        return;
    };
    assert_eq!(tags, [("key0".into(), 0, false), ("key1".into(), 1, false)]);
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

/// Anthropic keys chain: a request naming none passes over the first key,
/// which cannot be read, and goes with the next. A request naming the
/// other key goes with it.
#[tokio::test]
async fn source_value_pg_an_unreadable_first_key_is_passed_over() {
    let prefix = "gwsv-llmd-";
    let Some((tags, response)) = two_anthropic_keys(prefix, &[], Some('0')).await else {
        return;
    };
    assert_eq!(tags, [("key0".into(), 0, true), ("key1".into(), 1, false)]);
    assert!(response.credential_unavailable.is_none());
    assert!(!response.credential_skipped);
    assert_eq!(
        one_request(prefix, &response, None),
        (vec!["key1".into()], None)
    );
    assert_eq!(
        one_request(prefix, &response, Some("key1")),
        (vec!["key1".into()], None)
    );
}

/// A named key that cannot be read is still the one the request chose: it
/// goes with no key and is answered as that key's, never with another. A
/// request naming none is untouched by it.
#[tokio::test]
async fn source_value_pg_an_unreadable_named_key_is_not_replaced() {
    let prefix = "gwsv-llmp-";
    let Some((tags, response)) = two_anthropic_keys(prefix, &[], Some('1')).await else {
        return;
    };
    assert_eq!(tags, [("key0".into(), 0, false), ("key1".into(), 1, true)]);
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

/// The vault's order ranks its keys, and decides which goes on a request
/// naming none. Another vault's order of the same keys does not apply.
#[tokio::test]
async fn source_value_pg_the_vaults_order_ranks_its_keys() {
    let prefix = "gwsv-llmo-";
    let Some((tags, response)) = two_anthropic_keys(prefix, &[(0, 1), (1, 0)], None).await else {
        return;
    };
    assert_eq!(tags, [("key0".into(), 1, false), ("key1".into(), 0, false)]);
    assert_eq!(
        one_request(prefix, &response, None),
        (vec!["key1".into()], None)
    );
}

/// Answers every reference but the one whose last character is `self.0`
/// at once. That one never answers, as a secret manager out of reach.
struct HangsOn(char);

#[async_trait]
impl SourceProvider for HangsOn {
    fn id(&self) -> &'static str {
        "onepassword"
    }
    fn parse_ref(&self, raw: &str) -> Result<SourceRef, InvalidRef> {
        external_source::onepassword::parse_ref(raw)
    }
    async fn connect(&self, _: &str, _: &serde_json::Value) -> Result<Connected, SourceError> {
        Err(SourceError::Rejected)
    }
    async fn status(&self, _: &str) -> SourceStatus {
        SourceStatus::CONNECTED
    }
    async fn disconnect(&self, _: &str) {}
    async fn resolve(&self, _: &str, source_ref: &SourceRef) -> Result<Secret, SourceError> {
        let index = source_ref.as_str().chars().last();
        if index == Some(self.0) {
            std::future::pending::<()>().await;
        }
        Ok(Secret::new(format!("sk-proj-key{}", index.unwrap_or('?'))))
    }
    fn forget_value(&self, _: &str, _: &SourceRef) {}
    async fn entries(&self, _: &str, _: Option<&str>) -> Result<Arc<[SourceEntry]>, SourceError> {
        Err(SourceError::Unavailable)
    }
}

/// A session under `prefix` that lists `keys` LLM keys of type
/// `provider_type`, each read from `source` (`key{n}` from `{REF}{n}`),
/// `key0` ranked first (the lower id), each allowed by its own rule. The
/// vault is connected to the source (`{prefix}src`).
struct LlmWorld {
    pool: PgPool,
    engine: context::PolicyEngine,
    org: String,
    vault: String,
    session: String,
    token: String,
    prefix: &'static str,
}

impl LlmWorld {
    async fn new(
        prefix: &'static str,
        provider_type: &str,
        keys: usize,
        source: Arc<dyn SourceProvider>,
    ) -> Option<Self> {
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
        sqlx::query(
            "INSERT INTO external_sources (id, provider, status, vault_id, updated_at)
             VALUES ($1, 'onepassword', 'connected', $2, now())",
        )
        .bind(format!("{prefix}src"))
        .bind(&v)
        .execute(&pool)
        .await
        .unwrap();
        for n in 0..keys {
            let key = format!("{prefix}key{n}");
            sqlx::query(
                "INSERT INTO secrets
                   (id, scope, vault_id, name, type, value_source, source_ref, host_pattern,
                    updated_at)
                 VALUES ($1, 'workspace', $2, $1, $5, 'onepassword', $3, $4, now())",
            )
            .bind(&key)
            .bind(&v)
            .bind(format!("{REF}{n}"))
            .bind(HOST)
            .bind(provider_type)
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
        engine.sources = Arc::new(ExternalSourceService::new(vec![source], pool.clone()));
        Some(Self {
            pool,
            engine,
            org: o,
            vault: v,
            session: s,
            token,
            prefix,
        })
    }

    fn key(&self, n: usize) -> String {
        format!("{}key{n}", self.prefix)
    }

    fn cached(&self) -> crate::connect::CachedSession<'_> {
        crate::connect::CachedSession {
            organization_id: &self.org,
            workspace_id: &self.vault,
            session_id: &self.session,
            token: &self.token,
        }
    }

    /// Who is asking, as a request of the session carries it.
    fn proxy_ctx(&self) -> context::ProxyContext {
        context::ProxyContext {
            workspace_id: Some(self.vault.clone()),
            organization_id: Some(self.org.clone()),
            session_id: Some(self.session.clone()),
            session_name: None,
            session_token: self.token.clone(),
            unclaimed_until_ms: None,
        }
    }

    /// The answer for a request that names the keys `named` (by number),
    /// through `store` as the proxy reads it.
    async fn ask(
        &self,
        store: &dyn cache::CacheStore,
        named: &[usize],
    ) -> crate::connect::ConnectResponse {
        let ids: Vec<String> = named.iter().map(|n| self.key(*n)).collect();
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        crate::connect::resolve_from_cache_naming(self.cached(), HOST, &self.engine, store, &ids)
            .await
            .expect("resolve")
    }

    /// Another gateway on the same database and shared cache, with its own
    /// value cache, reading from `source`.
    fn other_gateway(&self, source: Arc<dyn SourceProvider>) -> context::PolicyEngine {
        let mut engine = engine_with_pepper(&self.pool, std::time::Duration::from_secs(1));
        engine.sources = Arc::new(ExternalSourceService::new(vec![source], self.pool.clone()));
        engine
    }

    /// [`Self::ask`], on the gateway `engine`.
    async fn ask_on(
        &self,
        engine: &context::PolicyEngine,
        store: &dyn cache::CacheStore,
        named: &[usize],
    ) -> crate::connect::ConnectResponse {
        let ids: Vec<String> = named.iter().map(|n| self.key(*n)).collect();
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        crate::connect::resolve_from_cache_naming(self.cached(), HOST, engine, store, &ids)
            .await
            .expect("resolve")
    }

    /// The vault's connection to the source deleted (a disconnect), or
    /// written again (connected again), with no flush.
    async fn change_source(&self, change: SourceChange) {
        let sql = match change {
            SourceChange::Disconnected => "DELETE FROM external_sources WHERE vault_id = $1",
            SourceChange::Reconnected => {
                "UPDATE external_sources SET updated_at = now() WHERE vault_id = $1"
            }
        };
        sqlx::query(sql)
            .bind(&self.vault)
            .execute(&self.pool)
            .await
            .unwrap();
    }

    async fn done(self) {
        reset(&self.pool, self.prefix).await;
    }
}

/// How [`LlmWorld::change_source`] changes the vault's connection.
#[derive(Clone, Copy, Debug)]
enum SourceChange {
    Disconnected,
    Reconnected,
}

/// Each LLM key of `response`, without the prefix, with whether it was left
/// unread until a request names it, sorted by id.
fn unread_marks(prefix: &str, response: &crate::connect::ConnectResponse) -> Vec<(String, bool)> {
    let mut marks: Vec<(String, bool)> = response
        .injection_rules
        .iter()
        .filter_map(|rule| rule.llm.as_ref())
        .map(|key| (key.id.trim_start_matches(prefix).to_string(), key.deferred))
        .collect();
    marks.sort();
    marks
}

/// A key a request goes with only when it names it (an OpenAI key after
/// the first) is not read until a request names it, so one whose secret
/// manager does not answer never holds up a request that names no key: it
/// goes with the first key at once.
#[tokio::test]
async fn source_value_pg_an_unnamed_second_key_is_not_waited_on() {
    let prefix = "gwsv-llmw-";
    let answer = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let world = LlmWorld::new(prefix, "openai", 2, Arc::new(HangsOn('1'))).await?;
        let session = world
            .engine
            .find_session(&world.token)
            .await
            .expect("the session");
        let response = world
            .engine
            .resolve_naming(&session, HOST, &[])
            .await
            .expect("resolve");
        world.done().await;
        Some(response)
    })
    .await
    .expect("resolved without waiting on key1's secret manager");
    let Some(response) = answer else {
        return;
    };
    assert_eq!(
        unread_marks(prefix, &response),
        [("key0".into(), false), ("key1".into(), true)]
    );
    assert!(response.credential_unavailable.is_none());
    assert!(!response.credential_skipped);
    assert_eq!(
        one_request(prefix, &response, None),
        (vec!["key0".into()], None)
    );
    // Chosen with no value it goes with no key and says so, never with the
    // first: the proxy resolves again naming it before that can happen.
    assert_eq!(
        one_request(prefix, &response, Some("key1")),
        (vec![], Some("key1".into()))
    );
}

/// Every key of a chain is read for a request that names none: any of them
/// may serve it (the next one heads the chain while the first rests, and a
/// refused call moves to it).
#[tokio::test]
async fn source_value_pg_every_key_of_a_chain_is_read() {
    let prefix = "gwsv-llmc-";
    let Some(world) = LlmWorld::new(prefix, "anthropic", 2, Arc::new(AllBut(None))).await else {
        return;
    };
    let response = world.ask(&*cache::in_memory(), &[]).await;
    assert_eq!(
        unread_marks(prefix, &response),
        [("key0".into(), false), ("key1".into(), false)]
    );
    world.done().await;
}

/// A request that names the second key finds it read: its rules are built
/// again with it, and the answer that is cached in place of the first one
/// has it too.
#[tokio::test]
async fn source_value_pg_a_named_key_is_read_when_a_request_names_it() {
    let prefix = "gwsv-llmn-";
    let Some(world) = LlmWorld::new(prefix, "openai", 2, Arc::new(AllBut(None))).await else {
        return;
    };
    let store = cache::in_memory();

    // No request named it: cached unread.
    let first = world.ask(&*store, &[]).await;
    assert_eq!(unread_marks(prefix, &first)[1], ("key1".into(), true));
    // A request names it: read, and that answer replaces the cached one.
    let named = world.ask(&*store, &[1]).await;
    assert_eq!(unread_marks(prefix, &named)[1], ("key1".into(), false));
    assert_eq!(
        one_request(prefix, &named, Some("key1")),
        (vec!["key1".into()], None)
    );
    let unnamed = world.ask(&*store, &[]).await;
    assert_eq!(unread_marks(prefix, &unnamed)[1], ("key1".into(), false));
    world.done().await;
}

/// Requests that take turns naming two keys find both read: the answer
/// read again for the second keeps the first one read, so neither is a
/// miss again.
#[tokio::test]
async fn source_value_pg_a_key_read_for_one_request_stays_read_for_the_next() {
    let prefix = "gwsv-llmt-";
    let Some(world) = LlmWorld::new(prefix, "openai", 3, Arc::new(AllBut(None))).await else {
        return;
    };
    let store = cache::in_memory();

    let one = world.ask(&*store, &[1]).await;
    assert_eq!(
        unread_marks(prefix, &one),
        [
            ("key0".into(), false),
            ("key1".into(), false),
            ("key2".into(), true)
        ]
    );
    let two = world.ask(&*store, &[2]).await;
    assert_eq!(
        unread_marks(prefix, &two),
        [
            ("key0".into(), false),
            ("key1".into(), false),
            ("key2".into(), false)
        ],
        "key1 stays read when key2 is read"
    );
    // Both are hits now: the cached answer names neither as unread.
    for n in [1, 2] {
        let id = world.key(n);
        let cached = world.ask(&*store, &[n]).await;
        assert!(!inject::llm_choice::names_deferred_llm_key(
            &cached.injection_rules,
            &[id.as_str()]
        ));
    }
    world.done().await;
}

/// A held call carrying the second key is released only if that key can
/// be read now: the check reads the keys the call carries, a key read only
/// when named included.
#[tokio::test]
async fn source_value_pg_a_release_reads_the_second_key_the_call_carries() {
    use crate::connect::{release_check, HeldRequest, Release};
    for (prefix, source, expected) in [
        ("gwsv-rel-ok-", AllBut(None), Release::Go),
        (
            "gwsv-rel-gone-",
            AllBut(Some('1')),
            Release::NoLongerAllowed,
        ),
    ] {
        let Some(world) = LlmWorld::new(prefix, "openai", 2, Arc::new(source)).await else {
            return;
        };
        let ctx = world.proxy_ctx();
        let carried = [world.key(1)];
        let held = HeldRequest {
            proxy_ctx: &ctx,
            policy_host: HOST,
            method: "POST",
            path: "/v1/responses",
            body: policy::ConditionBody::None,
            has_injections: true,
            is_llm_host: false,
            winning_connection_id: None,
            injected_secret_ids: &carried,
            approved_with: &[],
            limited: crate::connect::HeldLimit::default(),
        };
        assert_eq!(
            release_check(&world.engine, &held).await,
            expected,
            "{prefix}"
        );
        world.done().await;
    }
}

/// An open WebSocket carrying the second key stays open only while that
/// key can be read: its own check reads the keys it carries, as the release
/// check does.
#[tokio::test]
async fn source_value_pg_an_open_call_reads_the_second_key_it_carries() {
    use crate::connect::{open_call_check, Allowed, OpenCall};
    for (prefix, source, expected) in [
        ("gwsv-open-ok-", AllBut(None), Allowed::Yes),
        ("gwsv-open-gone-", AllBut(Some('1')), Allowed::No),
    ] {
        let Some(world) = LlmWorld::new(prefix, "openai", 2, Arc::new(source)).await else {
            return;
        };
        let call = OpenCall {
            proxy_ctx: Arc::new(world.proxy_ctx()),
            policy_host: HOST.to_string(),
            path: "/v1/responses".to_string(),
            has_injections: true,
            is_llm_host: false,
            winning_connection_id: None,
            injected_secret_ids: vec![world.key(1)],
            access_limit: None,
            host: HOST.to_string(),
            headers: hyper::HeaderMap::new(),
        };
        let store = cache::in_memory();
        // A request that named no key cached the answer first: the second
        // key is in it unread.
        let first = world.ask(&*store, &[]).await;
        assert!(unread_marks(prefix, &first)[1].1, "{prefix}: cached unread");
        assert_eq!(
            open_call_check(&world.engine, &*store, &call).await,
            expected,
            "{prefix}"
        );
        world.done().await;
    }
}

/// A request through the plain proxy or the address form (resolved by its
/// token, [`crate::connect::resolve_naming`]) that names the second key
/// finds it read, after a request that named none cached it unread.
#[tokio::test]
async fn source_value_pg_a_proxied_request_reads_the_key_it_names() {
    let prefix = "gwsv-llmx-";
    let Some(world) = LlmWorld::new(prefix, "openai", 2, Arc::new(AllBut(None))).await else {
        return;
    };
    let store = cache::in_memory();
    let first = crate::connect::resolve(&world.token, HOST, &world.engine, &*store)
        .await
        .expect("resolve");
    assert!(unread_marks(prefix, &first)[1].1, "cached unread");
    let key1 = world.key(1);
    let named =
        crate::connect::resolve_naming(&world.token, HOST, &world.engine, &*store, &[&key1])
            .await
            .expect("resolve");
    assert_eq!(unread_marks(prefix, &named)[1], ("key1".into(), false));
    assert_eq!(
        one_request(prefix, &named, Some("key1")),
        (vec!["key1".into()], None)
    );
    world.done().await;
}

/// A request on another gateway that names the third key finds the second
/// one as the cached answer read it, and does not read it again: that
/// gateway's own value cache never saw it, and its secret manager may be
/// slow. The answer still has the second key's source, for a refusal to
/// drop.
#[tokio::test]
async fn source_value_pg_another_gateway_keeps_the_keys_already_read() {
    let prefix = "gwsv-llmg-";
    let Some(world) = LlmWorld::new(prefix, "openai", 3, Arc::new(AllBut(None))).await else {
        return;
    };
    let store = cache::in_memory();
    let one = world.ask(&*store, &[1]).await;
    assert_eq!(unread_marks(prefix, &one)[1], ("key1".into(), false));

    let other = world.other_gateway(Arc::new(HangsOn('1')));
    let two = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        world.ask_on(&other, &*store, &[2]),
    )
    .await
    .expect("key1 was not read again");
    assert_eq!(
        unread_marks(prefix, &two),
        [
            ("key0".into(), false),
            ("key1".into(), false),
            ("key2".into(), false)
        ]
    );
    assert_eq!(
        one_request(prefix, &two, Some("key1")),
        (vec!["key1".into()], None)
    );
    let key1 = world.key(1);
    assert!(two
        .source_values
        .iter()
        .any(|source| source.secret_id == key1));
    world.done().await;
}

/// Answers every reference at once but those whose last character is in
/// `self.on`: each of those meets `self.meet` twice first (up to 5 s each),
/// with the other reads held there or with the test, so the test can act
/// while the read is under way.
struct MeetsOn {
    on: &'static str,
    meet: tokio::sync::Barrier,
}

#[async_trait]
impl SourceProvider for MeetsOn {
    fn id(&self) -> &'static str {
        "onepassword"
    }
    fn parse_ref(&self, raw: &str) -> Result<SourceRef, InvalidRef> {
        external_source::onepassword::parse_ref(raw)
    }
    async fn connect(&self, _: &str, _: &serde_json::Value) -> Result<Connected, SourceError> {
        Err(SourceError::Rejected)
    }
    async fn status(&self, _: &str) -> SourceStatus {
        SourceStatus::CONNECTED
    }
    async fn disconnect(&self, _: &str) {}
    async fn resolve(&self, _: &str, source_ref: &SourceRef) -> Result<Secret, SourceError> {
        let index = source_ref.as_str().chars().last();
        if index.is_some_and(|c| self.on.contains(c)) {
            for _ in 0..2 {
                tokio::time::timeout(std::time::Duration::from_secs(5), self.meet.wait())
                    .await
                    .map_err(|_| SourceError::Unavailable)?;
            }
        }
        Ok(Secret::new(format!("sk-proj-key{}", index.unwrap_or('?'))))
    }
    fn forget_value(&self, _: &str, _: &SourceRef) {}
    async fn entries(&self, _: &str, _: Option<&str>) -> Result<Arc<[SourceEntry]>, SourceError> {
        Err(SourceError::Unavailable)
    }
}

/// A flush while a request that names the third key is read again (the
/// secret manager disconnected, say) drops the second key the cached answer
/// had read: the answer stored for the third does not bring it back, and the
/// next request that names the second reads it again.
#[tokio::test]
async fn source_value_pg_a_flush_during_a_read_again_brings_nothing_back() {
    let prefix = "gwsv-llmf-";
    let Some(world) = LlmWorld::new(prefix, "openai", 3, Arc::new(AllBut(None))).await else {
        return;
    };
    let store = cache::in_memory();
    let one = world.ask(&*store, &[1]).await;
    assert_eq!(unread_marks(prefix, &one)[1], ("key1".into(), false));

    let source = Arc::new(MeetsOn {
        on: "2",
        meet: tokio::sync::Barrier::new(2),
    });
    let other = world.other_gateway(source.clone());
    let (two, ()) = tokio::join!(world.ask_on(&other, &*store, &[2]), async {
        // The read of key2 is under way: flush, then let it end.
        source.meet.wait().await;
        crate::connect::drop_connect_cache(&*store, &world.org, &world.vault).await;
        source.meet.wait().await;
    });
    assert_eq!(
        unread_marks(prefix, &two),
        [
            ("key0".into(), false),
            ("key1".into(), true),
            ("key2".into(), false)
        ],
        "key1 is not taken from the answer the flush dropped"
    );
    let key1 = world.key(1);
    assert!(!two
        .source_values
        .iter()
        .any(|source| source.secret_id == key1));
    let cached = world.ask(&*store, &[]).await;
    assert_eq!(unread_marks(prefix, &cached)[1], ("key1".into(), true));
    world.done().await;
}

/// A key given another account's value, and flushed, while a request
/// resolves: the answer that request built, still the first account's, is
/// stored after the flush and must not stay. The next request gets the
/// second account's.
#[tokio::test]
async fn source_value_pg_an_answer_from_before_a_flush_is_not_kept() {
    let source = Arc::new(MeetsOn {
        on: "0",
        meet: tokio::sync::Barrier::new(2),
    });
    let Some(world) = LlmWorld::new("gwsv-late-", "openai", 1, source.clone()).await else {
        return;
    };
    let store = cache::in_memory();
    let (first, ()) = tokio::join!(world.ask(&*store, &[]), async {
        // The key's row is read and its value is on its way: replace it,
        // flush, then let the request end.
        source.meet.wait().await;
        sqlx::query("UPDATE secrets SET current_version = 1 WHERE id = $1")
            .bind(world.key(0))
            .execute(&world.pool)
            .await
            .unwrap();
        crate::connect::drop_connect_cache(&*store, &world.org, &world.vault).await;
        source.meet.wait().await;
    });
    let version = |answer: &crate::connect::ConnectResponse| {
        let service = answer.injection_rules[0].service.as_ref();
        service.expect("a stored key's rule").version
    };
    assert_eq!(version(&first), 0, "resolved before the change");
    assert_eq!(version(&world.ask(&*store, &[]).await), 1);
    world.done().await;
}

/// A cache whose connect entries, while `armed`, are each read and then
/// held until another read meets it there, or for 300 ms: two requests that
/// read the entry together both see it as it was before either goes on, and
/// one that reads it alone waits a little.
struct ReadsMeet {
    inner: Arc<dyn cache::CacheStore>,
    armed: std::sync::atomic::AtomicBool,
    meet: tokio::sync::Barrier,
}

#[async_trait]
impl cache::CacheStore for ReadsMeet {
    async fn get_raw(&self, key: &str) -> Option<String> {
        let read = self.inner.get_raw(key).await;
        if key.starts_with("connect:") && self.armed.load(std::sync::atomic::Ordering::SeqCst) {
            let _ =
                tokio::time::timeout(std::time::Duration::from_millis(300), self.meet.wait()).await;
        }
        read
    }
    async fn set_raw(&self, key: &str, value: &str, ttl_secs: u64) {
        self.inner.set_raw(key, value, ttl_secs).await;
    }
    async fn del(&self, key: &str) {
        self.inner.del(key).await;
    }
    async fn del_by_prefix(&self, prefix: &str) {
        self.inner.del_by_prefix(prefix).await;
    }
    async fn del_by_parts(&self, head: &str, part: &str) {
        self.inner.del_by_parts(head, part).await;
    }
    async fn incr(&self, key: &str, ttl_secs: u64) -> Option<u64> {
        self.inner.incr(key, ttl_secs).await
    }
    async fn incrby(&self, key: &str, amount: u64, ttl_secs: u64) -> Option<u64> {
        self.inner.incrby(key, amount, ttl_secs).await
    }
}

/// Two requests that name the second and the third key at once, each read
/// again from the same cached answer and each reading the entry again to
/// store its own, leave both read: the stores take turns, so the later one
/// keeps the key the earlier one read.
#[tokio::test]
async fn source_value_pg_two_keys_read_again_at_once_both_stay_read() {
    let prefix = "gwsv-llmb-";
    let source = Arc::new(MeetsOn {
        on: "12",
        meet: tokio::sync::Barrier::new(2),
    });
    let Some(world) = LlmWorld::new(prefix, "openai", 3, source).await else {
        return;
    };
    let store = ReadsMeet {
        inner: cache::in_memory(),
        armed: std::sync::atomic::AtomicBool::new(false),
        meet: tokio::sync::Barrier::new(2),
    };
    let first = world.ask(&store, &[]).await;
    assert_eq!(
        unread_marks(prefix, &first),
        [
            ("key0".into(), false),
            ("key1".into(), true),
            ("key2".into(), true)
        ]
    );

    store.armed.store(true, std::sync::atomic::Ordering::SeqCst);
    let (one, two) = tokio::join!(world.ask(&store, &[1]), world.ask(&store, &[2]));
    store
        .armed
        .store(false, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(unread_marks(prefix, &one)[1], ("key1".into(), false));
    assert_eq!(unread_marks(prefix, &two)[2], ("key2".into(), false));
    let cached = world.ask(&store, &[]).await;
    assert_eq!(
        unread_marks(prefix, &cached),
        [
            ("key0".into(), false),
            ("key1".into(), false),
            ("key2".into(), false)
        ],
        "neither store dropped the key the other read"
    );
    world.done().await;
}

/// A source disconnected or connected again while a request that names the
/// third key is read again, whose flush has not landed yet: the second key
/// the cached answer had read is not carried into the new answer, as its
/// source's connection no longer has the generation it was read at.
#[tokio::test]
async fn source_value_pg_a_source_changed_during_a_read_again_is_not_carried() {
    for (prefix, change) in [
        ("gwsv-llmdisc-", SourceChange::Disconnected),
        ("gwsv-llmre-", SourceChange::Reconnected),
    ] {
        let Some(world) = LlmWorld::new(prefix, "openai", 3, Arc::new(AllBut(None))).await else {
            return;
        };
        let store = cache::in_memory();
        let one = world.ask(&*store, &[1]).await;
        let key1 = world.key(1);
        assert!(
            one.source_values
                .iter()
                .any(|source| source.secret_id == key1 && source.generation.is_some()),
            "{change:?}: key1 read with its source's generation"
        );

        let source = Arc::new(MeetsOn {
            on: "2",
            meet: tokio::sync::Barrier::new(2),
        });
        let other = world.other_gateway(source.clone());
        let (two, ()) = tokio::join!(world.ask_on(&other, &*store, &[2]), async {
            source.meet.wait().await;
            world.change_source(change).await;
            source.meet.wait().await;
        });
        assert_eq!(
            unread_marks(prefix, &two)[1],
            ("key1".into(), true),
            "{change:?}: key1 is not carried"
        );
        let cached = world.ask(&*store, &[]).await;
        assert_eq!(
            unread_marks(prefix, &cached)[1..],
            [("key1".into(), true), ("key2".into(), false)],
            "{change:?}: stored without key1, and with the key it read"
        );
        world.done().await;
    }
}

/// A cache on which a disconnect starts as a connect entry is stored, while
/// `armed`: the vault's connection is deleted on another connection, and the
/// entry is written 300 ms later. `delete` holds that disconnect, and
/// `waited` whether it was still waiting when the entry was written.
struct DisconnectsOnStore {
    inner: Arc<dyn cache::CacheStore>,
    pool: PgPool,
    vault: String,
    armed: std::sync::atomic::AtomicBool,
    delete: std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
    waited: std::sync::atomic::AtomicBool,
}

#[async_trait]
impl cache::CacheStore for DisconnectsOnStore {
    async fn get_raw(&self, key: &str) -> Option<String> {
        self.inner.get_raw(key).await
    }
    async fn set_raw(&self, key: &str, value: &str, ttl_secs: u64) {
        if key.starts_with("connect:")
            && self.armed.swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            let (pool, vault) = (self.pool.clone(), self.vault.clone());
            let delete = tokio::spawn(async move {
                sqlx::query("DELETE FROM external_sources WHERE vault_id = $1")
                    .bind(&vault)
                    .execute(&pool)
                    .await
                    .unwrap();
            });
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            self.waited
                .store(!delete.is_finished(), std::sync::atomic::Ordering::SeqCst);
            *self.delete.lock().unwrap() = Some(delete);
        }
        self.inner.set_raw(key, value, ttl_secs).await;
    }
    async fn del(&self, key: &str) {
        self.inner.del(key).await;
    }
    async fn del_by_prefix(&self, prefix: &str) {
        self.inner.del_by_prefix(prefix).await;
    }
    async fn del_by_parts(&self, head: &str, part: &str) {
        self.inner.del_by_parts(head, part).await;
    }
    async fn incr(&self, key: &str, ttl_secs: u64) -> Option<u64> {
        self.inner.incr(key, ttl_secs).await
    }
    async fn incrby(&self, key: &str, amount: u64, ttl_secs: u64) -> Option<u64> {
        self.inner.incrby(key, amount, ttl_secs).await
    }
}

/// A disconnect that comes while an answer carrying the second key is
/// stored waits for the store: the source's row stays locked until then, so
/// the flush that follows the disconnect drops the entry, and the key it
/// carried is gone with it.
#[tokio::test]
async fn source_value_pg_a_disconnect_waits_for_an_answer_being_stored() {
    let prefix = "gwsv-llmlate-";
    let Some(world) = LlmWorld::new(prefix, "openai", 3, Arc::new(AllBut(None))).await else {
        return;
    };
    let store = DisconnectsOnStore {
        inner: cache::in_memory(),
        pool: world.pool.clone(),
        vault: world.vault.clone(),
        armed: std::sync::atomic::AtomicBool::new(false),
        delete: std::sync::Mutex::new(None),
        waited: std::sync::atomic::AtomicBool::new(false),
    };
    let one = world.ask(&store, &[1]).await;
    assert_eq!(unread_marks(prefix, &one)[1], ("key1".into(), false));

    store.armed.store(true, std::sync::atomic::Ordering::SeqCst);
    let two = world.ask(&store, &[2]).await;
    assert_eq!(
        unread_marks(prefix, &two)[1],
        ("key1".into(), false),
        "key1 was carried, its source current when checked"
    );
    assert!(
        store.waited.load(std::sync::atomic::Ordering::SeqCst),
        "the disconnect waited for the store"
    );
    let delete = store.delete.lock().unwrap().take().expect("a disconnect");
    delete.await.unwrap();
    // The disconnect's own flush, after its delete.
    crate::connect::drop_connect_cache(&store, &world.org, &world.vault).await;
    let cached = world.ask(&store, &[]).await;
    assert_eq!(
        unread_marks(prefix, &cached)[1],
        ("key1".into(), true),
        "after the flush, key1 is read again only when named"
    );
    world.done().await;
}

/// A cache whose connect entry writes, while `armed`, hang for 3 s: a
/// shared store that has stopped answering.
struct SlowWrites {
    inner: Arc<dyn cache::CacheStore>,
    armed: std::sync::atomic::AtomicBool,
}

#[async_trait]
impl cache::CacheStore for SlowWrites {
    async fn get_raw(&self, key: &str) -> Option<String> {
        self.inner.get_raw(key).await
    }
    async fn set_raw(&self, key: &str, value: &str, ttl_secs: u64) {
        if key.starts_with("connect:") && self.armed.load(std::sync::atomic::Ordering::SeqCst) {
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        }
        self.inner.set_raw(key, value, ttl_secs).await;
    }
    async fn del(&self, key: &str) {
        self.inner.del(key).await;
    }
    async fn del_by_prefix(&self, prefix: &str) {
        self.inner.del_by_prefix(prefix).await;
    }
    async fn del_by_parts(&self, head: &str, part: &str) {
        self.inner.del_by_parts(head, part).await;
    }
    async fn incr(&self, key: &str, ttl_secs: u64) -> Option<u64> {
        self.inner.incr(key, ttl_secs).await
    }
    async fn incrby(&self, key: &str, amount: u64, ttl_secs: u64) -> Option<u64> {
        self.inner.incrby(key, amount, ttl_secs).await
    }
}

/// An answer carrying a key is written with its source's row locked, so a
/// write that hangs is given up after a while, not held: the locks and the
/// database connection go, the entry is taken back, and the answer returned
/// carries nothing it could not store.
#[tokio::test]
async fn source_value_pg_a_hung_write_does_not_hold_the_source_locked() {
    let prefix = "gwsv-llmslow-";
    let Some(world) = LlmWorld::new(prefix, "openai", 3, Arc::new(AllBut(None))).await else {
        return;
    };
    let store = SlowWrites {
        inner: cache::in_memory(),
        armed: std::sync::atomic::AtomicBool::new(false),
    };
    let one = world.ask(&store, &[1]).await;
    assert_eq!(unread_marks(prefix, &one)[1], ("key1".into(), false));

    store.armed.store(true, std::sync::atomic::Ordering::SeqCst);
    let started = std::time::Instant::now();
    let two = world.ask(&store, &[2]).await;
    assert!(
        started.elapsed() < std::time::Duration::from_millis(2500),
        "given up on the write after {:?}",
        started.elapsed()
    );
    assert_eq!(
        unread_marks(prefix, &two)[1],
        ("key1".into(), true),
        "key1 is not carried in an answer that was not stored"
    );
    let key = crate::connect::connect_cache_key(&world.org, &world.vault, &world.session, HOST);
    assert!(
        store.inner.get_raw(&key).await.is_none(),
        "the entry is taken back"
    );
    world.done().await;
}
