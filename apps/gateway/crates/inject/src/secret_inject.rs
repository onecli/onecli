//! Secret-to-injection mapping and OpenAI OAuth token refresh.
//!
//! Converts decrypted secret values into injection instructions based on the
//! secret type (anthropic, openai, generic). OpenAI supports both API keys
//! (plain string) and OAuth credentials (JSON with tokens). Also handles
//! OpenAI OAuth token refresh and credential persistence.

use tracing::{debug, warn};

use crate::llm_choice::LlmKey;
use crate::Injection;
use anyhow::{Context, Result};
use common::util;
use crypto::CryptoService;
use db::SecretHosts;
use sqlx::PgPool;

/// Whether a secret's metadata marks it as an OAuth (ChatGPT session)
/// credential. Missing/other metadata means api-key — the historical default
/// and how every pre-authMode row behaves.
#[must_use]
pub fn is_oauth_mode(metadata: Option<&serde_json::Value>) -> bool {
    metadata
        .and_then(|m| m.get("authMode"))
        .and_then(|v| v.as_str())
        == Some("oauth")
}

/// Build injection instructions for a secret based on its type.
pub fn build_injections(
    secret_type: &str,
    decrypted_value: &str,
    injection_config: Option<&serde_json::Value>,
    metadata: Option<&serde_json::Value>,
) -> Vec<Injection> {
    match secret_type {
        // Whatever header the agent authenticates with (`x-api-key`, a
        // bearer, or none on the address form), the credential goes on in
        // its own shape and the other header comes off, so the vault's key is
        // the only credential upstream reads. An agent cannot know which kind
        // of key the vault holds.
        "anthropic" => {
            let is_oauth = decrypted_value.starts_with("sk-ant-oat");
            if is_oauth {
                // Anthropic reads an OAuth token only beside its beta flag. A
                // client in OAuth mode lists it itself, any other does not.
                vec![
                    Injection::SetHeader {
                        name: "authorization".to_string(),
                        value: format!("Bearer {decrypted_value}").into(),
                    },
                    Injection::RemoveHeader {
                        name: "x-api-key".to_string(),
                    },
                    Injection::AddHeaderItem {
                        name: "anthropic-beta".to_string(),
                        item: "oauth-2025-04-20".to_string(),
                    },
                ]
            } else {
                vec![
                    Injection::SetHeader {
                        name: "x-api-key".to_string(),
                        value: decrypted_value.to_string().into(),
                    },
                    Injection::RemoveHeader {
                        name: "authorization".to_string(),
                    },
                ]
            }
        }

        "openai" => {
            if is_oauth_mode(metadata) {
                let auth: serde_json::Value = match serde_json::from_str(decrypted_value) {
                    Ok(v) => v,
                    Err(e) => {
                        warn!(error = %e, "openai oauth secret: failed to parse value");
                        return vec![];
                    }
                };
                let tokens = auth.get("tokens");
                let access_token = tokens
                    .and_then(|t| t.get("access_token"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let account_id = tokens
                    .and_then(|t| t.get("account_id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if access_token.is_empty() {
                    warn!("openai oauth secret: no access_token found");
                    return vec![];
                }
                let mut injections = vec![Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: format!("Bearer {access_token}").into(),
                }];
                if !account_id.is_empty() {
                    injections.push(Injection::SetHeader {
                        name: "chatgpt-account-id".to_string(),
                        value: account_id.to_string().into(),
                    });
                }
                injections
            } else {
                vec![Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: format!("Bearer {decrypted_value}").into(),
                }]
            }
        }

        "generic" => {
            let config = injection_config.and_then(|v| v.as_object());

            let header_name = config
                .and_then(|c| c.get("headerName"))
                .and_then(|v| v.as_str());

            let param_name = config
                .and_then(|c| c.get("paramName"))
                .and_then(|v| v.as_str());

            if header_name.is_some() && param_name.is_some() {
                warn!("generic secret has both headerName and paramName; using headerName");
            }

            if let Some(header_name) = header_name {
                let value_format = config
                    .and_then(|c| c.get("valueFormat"))
                    .and_then(|v| v.as_str());

                let value = match value_format {
                    Some(fmt) => fmt.replace("{value}", decrypted_value),
                    None => decrypted_value.to_string(),
                };

                vec![Injection::SetHeader {
                    name: header_name.to_string(),
                    value: value.into(),
                }]
            } else if let Some(param_name) = param_name {
                let param_format = config
                    .and_then(|c| c.get("paramFormat"))
                    .and_then(|v| v.as_str());

                let value = match param_format {
                    Some(fmt) => fmt.replace("{value}", decrypted_value),
                    None => decrypted_value.to_string(),
                };

                vec![Injection::SetParam {
                    name: param_name.to_string(),
                    value: value.into(),
                }]
            } else if let Some(path_template) = config
                .and_then(|c| c.get("pathTemplate"))
                .and_then(|v| v.as_str())
            {
                vec![Injection::SetPath {
                    template: path_template.to_string(),
                    value: decrypted_value.to_string().into(),
                }]
            } else if let (Some(path_regex), Some(path_replacement)) = (
                config
                    .and_then(|c| c.get("pathRegex"))
                    .and_then(|v| v.as_str()),
                config
                    .and_then(|c| c.get("pathReplacement"))
                    .and_then(|v| v.as_str()),
            ) {
                vec![Injection::ReplacePathRegex {
                    pattern: path_regex.to_string(),
                    replacement: path_replacement.to_string(),
                    value: decrypted_value.to_string().into(),
                }]
            } else {
                vec![]
            }
        }

        _ => vec![],
    }
}

/// The host-match patterns a secret of `secret_type` injects its credential on,
/// given its stored `host_pattern` and `metadata`. Single source of truth shared
/// by the connect-time injection filter (`secret_injects_on_host`) AND policy
/// enforcement ([`find_secret_hosts`] → v2 `Target::Secret`), so injection
/// coverage ⊆ enforcement coverage BY CONSTRUCTION — the secret analog of the
/// provider-registry host fix. Every secret covers its own stored `host_pattern`;
/// only an OAuth-mode `openai` secret (`metadata.authMode == "oauth"`) adds the
/// extra hosts one ChatGPT credential is valid across (`api.openai.com`, ChatGPT,
/// and their subdomains) regardless of which host it was stored under. An
/// API-key-mode secret — or one with no metadata at all, which is the same thing
/// (`build_injections` treats missing metadata as api-key, and the pre-authMode
/// legacy rows are all API keys) — stays on its stored host: an OpenAI API key is
/// not a ChatGPT credential, and expanding it both leaked the key beyond its
/// configured host and broke Codex's OAuth login (#490). Returned as
/// `host_matches` patterns, so `*.openai.com` covers every `.openai.com`
/// subdomain.
#[must_use]
pub fn secret_host_patterns(
    secret_type: &str,
    host_pattern: &str,
    metadata: Option<&serde_json::Value>,
) -> Vec<String> {
    let mut patterns = vec![host_pattern.to_string()];
    if secret_type == "openai" && is_oauth_mode(metadata) {
        for extra in [
            "api.openai.com",
            "chatgpt.com",
            "*.chatgpt.com",
            "*.openai.com",
        ] {
            if !patterns.iter().any(|p| p == extra) {
                patterns.push(extra.to_string());
            }
        }
    }
    patterns
}

/// Whether a stored host pattern is a shape a CREDENTIAL may be injected on.
///
/// The write-time validator (`hostPatternSchema`) refuses to store a pattern
/// whose tail is a wildcard, because such a pattern names no owner: `*.foo.*`
/// spans `foo.com`, `foo.so`, and equally `foo.xyz`, which anyone can register.
/// This is the same rule enforced at READ time, and it exists because write-time
/// validation only binds rows written after it shipped. Rows that predate it are
/// still in the database, and a matcher change must never silently hand a live
/// credential to a host such a row was never actually injecting on.
///
/// Decision-only rules (allow/block/ask) are unaffected: this gate is on the
/// credential-selection path alone, where the blast radius is a leaked secret
/// rather than a widened permission.
fn is_injectable_host_pattern(pattern: &str) -> bool {
    // A single `*` is the long-standing prefix/suffix form and stays as-is.
    if pattern.bytes().filter(|b| *b == b'*').count() < 2 {
        return true;
    }
    // Multi-wildcard: every label after the last `*` must be literal, and there
    // must be at least one — i.e. the pattern ends by naming a real domain.
    pattern.rsplit('.').next().is_some_and(|last| last != "*")
}

/// OpenAI's OAuth token service. A real Codex authorization-code (or refresh)
/// exchange there authenticates with its own OAuth parameters — an injected
/// `Authorization` header makes it fail with 401 `invalid_client` (#490) — and
/// the default-interception contract promises non-synthetic login requests are
/// forwarded untouched (`default_interceptions::codex_oauth_refresh`). So
/// `openai` secrets NEVER inject here, even though the OAuth-mode pattern set
/// reaches it via `*.openai.com`. Injection-only: enforcement keeps the full
/// pattern set (a rule on the secret still covers this host — wider is
/// fail-safe).
const OPENAI_AUTH_HOST: &str = "auth.openai.com";

/// Whether a secret's credential is injected on `hostname` — the metadata-aware
/// pattern match minus the `auth.openai.com` carve-out. The connect-time
/// injection filter (`connect::resolve_secret_injections`) and the availability
/// probe (`connect::out_of_session_secret`) both go through here, so "would
/// inject" and "counts as an available credential" can never disagree.
#[must_use]
pub fn secret_injects_on_host(
    secret_type: &str,
    host_pattern: &str,
    metadata: Option<&serde_json::Value>,
    hostname: &str,
) -> bool {
    if secret_type == "openai" && hostname.eq_ignore_ascii_case(OPENAI_AUTH_HOST) {
        return false;
    }
    secret_host_patterns(secret_type, host_pattern, metadata)
        .iter()
        .filter(|p| is_injectable_host_pattern(p))
        .any(|p| common::util::host_matches(hostname, p))
}

/// The LLM provider types whose credential shape the gateway knows
/// (`build_injections` derives the headers from the type alone): the name an
/// agent choosing among keys is shown, and whether the provider's keys form
/// a chain ([`llm_provider_chains`]). The one list every "is this an LLM
/// key" check reads, so the ranks below and any other caller agree on which
/// types count.
const LLM_PROVIDERS: [(&str, &str, bool); 2] = [
    ("anthropic", "Anthropic", true),
    ("openai", "OpenAI", false),
];

/// Whether a secret `type` is one of the LLM provider types ([`LLM_PROVIDERS`]).
#[must_use]
pub fn is_llm_provider_type(secret_type: &str) -> bool {
    llm_provider_display_name(secret_type).is_some()
}

/// The display name of an LLM provider type, `None` for any other type.
#[must_use]
pub fn llm_provider_display_name(secret_type: &str) -> Option<&'static str> {
    LLM_PROVIDERS
        .iter()
        .find(|(provider, ..)| *provider == secret_type)
        .map(|(_, name, _)| *name)
}

/// Whether a provider's keys form a chain: a request that names no key goes
/// with the first one in the vault's order that is not resting, and moves
/// to the next when a key is refused for its own reason
/// ([`crate::llm_choice`]). Anthropic only: an OpenAI sign-in and an OpenAI
/// API key are sent to different hosts and paths, so one request cannot
/// move between them.
#[must_use]
pub fn llm_provider_chains(secret_type: &str) -> bool {
    LLM_PROVIDERS
        .iter()
        .any(|(provider, _, chains)| *provider == secret_type && *chains)
}

/// The LLM key `secret` is among `secrets`, the session's secrets for one
/// host, or `None` for a secret that is not an LLM key.
///
/// Every LLM key of the session is built into a rule, tagged with its rank
/// among its provider's keys ([`llm_rank`]). Rank 0 goes on a request that
/// names no key of a provider whose keys do not chain; for one whose keys
/// chain, the rank is the order a request moves along ([`crate::llm_choice`]).
/// Several custom secrets on one host are a legitimate setup (different
/// headers, different params) and are never LLM keys.
///
/// The pools are fetched with no `ORDER BY` and concatenated, so the rank
/// is decided on the rows themselves and is the same every time, whatever
/// their order.
#[must_use]
pub fn llm_key(secret: &db::SecretRow, secrets: &[db::SecretRow]) -> Option<LlmKey> {
    if !is_llm_provider_type(&secret.type_) {
        return None;
    }
    let rank = secrets
        .iter()
        .filter(|other| other.type_ == secret.type_ && llm_rank(other) < llm_rank(secret))
        .count();
    Some(LlmKey {
        id: secret.id.clone(),
        name: secret.name.clone(),
        provider: secret.type_.clone(),
        rank: u16::try_from(rank).unwrap_or(u16::MAX),
        subscription: is_oauth_mode(secret.metadata.as_ref()),
        unavailable: false,
        version: secret.current_version,
        deferred: false,
    })
}

/// Precedence key for two keys of one LLM provider. Lower sorts first. The
/// same order as the API's `llm-key-order-service.ts`, which shows it:
/// 1. a key the vault's order places, lowest place first;
/// 2. for a provider whose keys chain, a subscription (`authMode` oauth)
///    before an API key, so a vault with no order spends its plans before
///    metered credit;
/// 3. the vault's own key before an organization key shared with it, so an
///    organization credential never stands in front of the vault's own
///    unasked;
/// 4. the lower id.
///
/// `scope` is compared as a string to match how the rest of the gateway
/// reads the column (`assemble.rs`, `enforce.rs`).
fn llm_rank(secret: &db::SecretRow) -> (bool, Option<i32>, bool, bool, &str) {
    let metered = llm_provider_chains(&secret.type_) && !is_oauth_mode(secret.metadata.as_ref());
    (
        secret.llm_position.is_none(),
        secret.llm_position,
        metered,
        secret.scope == "organization",
        secret.id.as_str(),
    )
}

/// If the OpenAI OAuth access_token is expired, refresh it and persist the
/// updated credentials, unless the secret's value is no longer the one at
/// `version` ([`db::update_secret_value`]). Returns `Some(updated_json)` on
/// successful refresh, or `None` to fall through with the original (possibly
/// expired) value.
pub async fn refresh_openai_oauth_if_expired(
    crypto: &CryptoService,
    pool: &sqlx::PgPool,
    decrypted_json: &str,
    org_id: &str,
    secret_id: &str,
    version: i32,
) -> Option<String> {
    let mut auth: serde_json::Value = serde_json::from_str(decrypted_json).ok()?;
    let access_token = auth.get("tokens")?.get("access_token")?.as_str()?;

    let exp = util::parse_jwt_exp(access_token)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock")
        .as_secs() as i64;

    if exp > now + 300 {
        return None;
    }

    let refresh_token = auth.get("tokens")?.get("refresh_token")?.as_str()?;
    debug!(secret_id, "openai oauth access_token expired, refreshing");

    match refresh_openai_oauth_token(refresh_token).await {
        Ok((new_access, new_refresh)) => {
            auth["tokens"]["access_token"] = serde_json::Value::String(new_access);
            if let Some(rt) = new_refresh {
                auth["tokens"]["refresh_token"] = serde_json::Value::String(rt);
            }

            let updated_json = serde_json::to_string(&auth).ok()?;

            let owner = crypto::owners::SECRET_VALUE.owner(org_id, secret_id);
            if let Ok(encrypted) = crypto.encrypt(&updated_json, &owner).await {
                match db::update_secret_value(pool, secret_id, version, &encrypted).await {
                    Ok(true) => {}
                    Ok(false) => debug!(
                        secret_id,
                        "secret changed during an openai oauth refresh; keeping the newer value"
                    ),
                    Err(e) => warn!(error = ?e, "failed to persist refreshed openai oauth token"),
                }
            }

            Some(updated_json)
        }
        Err(e) => {
            warn!(error = ?e, "openai oauth token refresh failed, using expired token");
            None
        }
    }
}

const OPENAI_TOKEN_URL: &str = "https://auth.openai.com/oauth/token";

/// Public OAuth client id of the Codex CLI — the app that issued the vaulted
/// ChatGPT session we are refreshing.
///
/// `auth.openai.com` rejects a `refresh_token` grant that omits it with
/// 400 `Missing 'client_id'`, so without this the refresh can never succeed and
/// the session hard-expires with the access token (~10 days).
///
/// A constant rather than configuration: it identifies OpenAI's own first-party
/// CLI, is hardcoded in the open-source Codex client, and the vaulted
/// `auth.json` has no `client_id` field to read it from. That is unlike the
/// OAuth providers in the `apps` crate, which take a `client_id_env` because an
/// operator supplies their own app there.
const OPENAI_CODEX_CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";

/// Form body for the refresh_token grant. Split out from the request so the
/// field set can be asserted — sending it needs the network.
fn refresh_token_form(refresh_token: &str) -> [(&'static str, &str); 3] {
    [
        ("client_id", OPENAI_CODEX_CLIENT_ID),
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
    ]
}

/// Refresh an OpenAI OAuth access_token using the refresh_token.
async fn refresh_openai_oauth_token(
    refresh_token: &str,
) -> anyhow::Result<(String, Option<String>)> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    let resp = CLIENT
        .get_or_init(reqwest::Client::new)
        .post(OPENAI_TOKEN_URL)
        .timeout(std::time::Duration::from_secs(10))
        .form(&refresh_token_form(refresh_token))
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("openai oauth token refresh request failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(anyhow::anyhow!(
            "openai oauth token refresh failed ({status}): {body}"
        ));
    }

    let body: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| anyhow::anyhow!("openai oauth token refresh response parse failed: {e}"))?;

    let access_token = body
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("openai oauth token refresh response missing access_token"))?
        .to_string();

    let refresh_token = body
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(String::from);

    Ok((access_token, refresh_token))
}

#[derive(sqlx::FromRow)]
struct SecretHostRow {
    id: String,
    host_pattern: String,
    scope: String,
    #[sqlx(rename = "type")]
    type_: String,
    metadata: Option<serde_json::Value>,
}

/// Resolve the host patterns of the acting org+workspace custom secrets so the
/// block/allow engine can let a `secret` target permit/deny its host.
/// ORG+WORKSPACE-FENCED on every arm — a workspace secret via `workspace_id = $2` (a
/// workspace id is unique and belongs to one org, mirroring `find_secrets_by_workspace`),
/// an org secret via `organization_id = $1 AND scope = 'organization'` — so a
/// forged/foreign `secret_id` or scope can NEVER pull another org's host (it simply
/// isn't in the fenced set). Run once at connect (cached with `PolicyV2Rules`);
/// the per-request path never touches the DB.
pub async fn find_secret_hosts(
    pool: &PgPool,
    organization_id: &str,
    workspace_id: &str,
) -> Result<SecretHosts> {
    let rows: Vec<SecretHostRow> = sqlx::query_as::<_, SecretHostRow>(
        r#"
        SELECT id, host_pattern, scope, type, metadata FROM secrets
        WHERE (vault_id = $2
           OR (organization_id = $1 AND scope = 'organization'))
          AND deleted_at IS NULL
        "#,
    )
    .bind(organization_id)
    .bind(workspace_id)
    .fetch_all(pool)
    .await
    .context("resolving secret hosts")?;

    let mut hosts = SecretHosts::default();
    for row in rows {
        // Expand each secret to EVERY host its credential injects on (an
        // OAuth-mode OpenAI secret covers several), so enforcement ⊇ injection.
        let patterns = secret_host_patterns(&row.type_, &row.host_pattern, row.metadata.as_ref());
        match row.scope.as_str() {
            "workspace" => hosts.workspace_hosts.extend(patterns.iter().cloned()),
            "organization" => hosts.org_hosts.extend(patterns.iter().cloned()),
            _ => {}
        }
        hosts.by_id.insert(row.id, patterns);
    }
    Ok(hosts)
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── openai oauth refresh ───────────────────────────────────────────

    // The regression guard for a refresh that never once succeeded: without
    // `client_id`, auth.openai.com answers 400 "Missing 'client_id'", the
    // gateway falls through to the expired token, and every chatgpt.com request
    // 401s until the user re-authenticates by hand.
    #[test]
    fn refresh_token_form_sends_client_id_and_the_grant() {
        let form = refresh_token_form("rt-abc123");

        assert_eq!(
            form,
            [
                ("client_id", OPENAI_CODEX_CLIENT_ID),
                ("grant_type", "refresh_token"),
                ("refresh_token", "rt-abc123"),
            ]
        );
    }

    // Pinned as a literal: a typo here is not a compile error and not a test
    // failure elsewhere — it surfaces as `invalid_client` from OpenAI, inside a
    // warning, roughly ten days after anyone touched this.
    #[test]
    fn client_id_is_the_codex_cli_app() {
        assert_eq!(OPENAI_CODEX_CLIENT_ID, "app_EMoamEEZ73f0CkXaXp7hrann");
    }

    // Same reasoning: the endpoint is only exercised against the network, so a
    // wrong URL fails at runtime rather than here.
    #[test]
    fn token_url_is_the_openai_oauth_endpoint() {
        assert_eq!(OPENAI_TOKEN_URL, "https://auth.openai.com/oauth/token");
    }

    // ── llm_key ─────────────────────────────────────────────────────────

    fn secret_row(id: &str, type_: &str, scope: &str) -> db::SecretRow {
        db::SecretRow {
            id: id.to_string(),
            name: id.to_string(),
            scope: scope.to_string(),
            type_: type_.to_string(),
            value_source: "inline".to_string(),
            encrypted_value: Some("enc".to_string()),
            source_ref: None,
            host_pattern: "api.anthropic.com".to_string(),
            path_pattern: None,
            injection_config: None,
            metadata: None,
            ..Default::default()
        }
    }

    /// The ids of the LLM keys ranked first of their provider.
    fn defaults(secrets: &[db::SecretRow]) -> Vec<&str> {
        secrets
            .iter()
            .filter(|s| llm_key(s, secrets).is_some_and(|key| key.rank == 0))
            .map(|s| s.id.as_str())
            .collect()
    }

    /// The ids of `provider`'s keys in rank order.
    fn ranked<'a>(secrets: &'a [db::SecretRow], provider: &str) -> Vec<&'a str> {
        let mut keys: Vec<(u16, &str)> = secrets
            .iter()
            .filter(|s| s.type_ == provider)
            .filter_map(|s| llm_key(s, secrets).map(|key| (key.rank, s.id.as_str())))
            .collect();
        keys.sort_unstable();
        keys.into_iter().map(|(_, id)| id).collect()
    }

    fn with_auth_mode(mut secret: db::SecretRow, mode: &str) -> db::SecretRow {
        secret.metadata = Some(serde_json::json!({ "authMode": mode }));
        secret
    }

    fn placed(mut secret: db::SecretRow, position: i32) -> db::SecretRow {
        secret.llm_position = Some(position);
        secret
    }

    // The regression guard for a production bug: an org API key and a
    // workspace OAuth token both reached one session, and the ORG key went
    // upstream. The workspace's key ranks first.
    #[test]
    fn the_workspace_key_ranks_before_the_organizations() {
        let secrets = vec![
            secret_row("org-key", "anthropic", "organization"),
            secret_row("ws-key", "anthropic", "workspace"),
        ];
        assert_eq!(defaults(&secrets), ["ws-key"]);

        let org = llm_key(&secrets[0], &secrets).expect("an LLM key");
        assert_eq!(
            org,
            LlmKey {
                id: "org-key".to_string(),
                name: "org-key".to_string(),
                provider: "anthropic".to_string(),
                rank: 1,
                subscription: false,
                unavailable: false,
                version: 0,
                deferred: false,
            }
        );
    }

    // Order must not decide the rank: the pools are concatenated org-first
    // today, but the precedence is a property of the rows.
    #[test]
    fn the_rank_does_not_depend_on_pool_order() {
        let secrets = vec![
            secret_row("ws-key", "anthropic", "workspace"),
            secret_row("org-key", "anthropic", "organization"),
        ];
        assert_eq!(defaults(&secrets), ["ws-key"]);
    }

    // Two keys of one kind in ONE workspace: the lower id, whatever the order.
    #[test]
    fn same_scope_tie_resolves_to_the_lower_id_in_any_order() {
        for secrets in [
            vec![
                secret_row("b-key", "anthropic", "workspace"),
                secret_row("a-key", "anthropic", "workspace"),
            ],
            vec![
                secret_row("a-key", "anthropic", "workspace"),
                secret_row("b-key", "anthropic", "workspace"),
            ],
        ] {
            assert_eq!(defaults(&secrets), ["a-key"]);
        }
    }

    // Scope still outranks the id: an org key with a lower id never beats a
    // workspace key of the same kind.
    #[test]
    fn scope_outranks_the_id_tie_break() {
        let secrets = vec![
            secret_row("z-ws", "anthropic", "workspace"),
            secret_row("a-org", "anthropic", "organization"),
        ];
        assert_eq!(defaults(&secrets), ["z-ws"]);
    }

    // With no order set, a vault spends its subscriptions before its paid
    // keys: a shared subscription ranks before the vault's own API key.
    #[test]
    fn subscriptions_rank_before_api_keys() {
        let secrets = vec![
            with_auth_mode(secret_row("a-key", "anthropic", "workspace"), "api-key"),
            with_auth_mode(secret_row("z-sub", "anthropic", "workspace"), "oauth"),
            with_auth_mode(
                secret_row("b-org-sub", "anthropic", "organization"),
                "oauth",
            ),
            secret_row("c-legacy", "anthropic", "workspace"),
        ];
        assert_eq!(
            ranked(&secrets, "anthropic"),
            ["z-sub", "b-org-sub", "a-key", "c-legacy"]
        );
        assert!(llm_key(&secrets[1], &secrets).is_some_and(|key| key.subscription));
        assert!(llm_key(&secrets[0], &secrets).is_some_and(|key| !key.subscription));
    }

    // The vault's order comes first; a key it does not place follows the
    // placed ones, by the rules above.
    #[test]
    fn the_vaults_order_ranks_first() {
        let secrets = vec![
            placed(
                with_auth_mode(secret_row("sub-1", "anthropic", "workspace"), "oauth"),
                5,
            ),
            placed(
                with_auth_mode(secret_row("key", "anthropic", "workspace"), "api-key"),
                2,
            ),
            with_auth_mode(secret_row("sub-new", "anthropic", "workspace"), "oauth"),
            placed(
                with_auth_mode(secret_row("org-sub", "anthropic", "organization"), "oauth"),
                9,
            ),
        ];
        assert_eq!(
            ranked(&secrets, "anthropic"),
            ["key", "sub-1", "org-sub", "sub-new"]
        );
    }

    // OpenAI keys do not chain: a sign-in does not outrank an API key, and
    // the first stays the vault's own, then the lower id.
    #[test]
    fn openai_keys_keep_scope_then_id() {
        let secrets = vec![
            with_auth_mode(secret_row("a-key", "openai", "workspace"), "api-key"),
            with_auth_mode(secret_row("b-login", "openai", "workspace"), "oauth"),
        ];
        assert_eq!(ranked(&secrets, "openai"), ["a-key", "b-login"]);
    }

    #[test]
    fn each_llm_provider_has_its_own_first_key() {
        let secrets = vec![
            secret_row("anthropic-ws", "anthropic", "workspace"),
            secret_row("openai-ws", "openai", "workspace"),
            secret_row("openai-ws-2", "openai", "workspace"),
        ];
        assert_eq!(defaults(&secrets), ["anthropic-ws", "openai-ws"]);
    }

    // Several generic secrets on one host are a legitimate setup (different
    // headers, different params): none of them is an LLM key.
    #[test]
    fn a_custom_secret_is_no_llm_key() {
        let secrets = vec![
            secret_row("generic-1", "generic", "workspace"),
            secret_row("generic-2", "generic", "organization"),
        ];
        assert!(secrets.iter().all(|s| llm_key(s, &secrets).is_none()));
    }

    // ── build_injections: anthropic ────────────────────────────────────

    #[test]
    fn build_injections_anthropic_api_key() {
        let injections = build_injections("anthropic", "sk-ant-api03-test", None, None);
        assert_eq!(injections.len(), 2);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "x-api-key".to_string(),
                value: "sk-ant-api03-test".to_string().into(),
            }
        );
        assert_eq!(
            injections[1],
            Injection::RemoveHeader {
                name: "authorization".to_string(),
            }
        );
    }

    #[test]
    fn build_injections_anthropic_oauth() {
        let injections = build_injections("anthropic", "sk-ant-oat-test-token", None, None);
        assert_eq!(
            injections,
            vec![
                Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: "Bearer sk-ant-oat-test-token".to_string().into(),
                },
                Injection::RemoveHeader {
                    name: "x-api-key".to_string(),
                },
                Injection::AddHeaderItem {
                    name: "anthropic-beta".to_string(),
                    item: "oauth-2025-04-20".to_string(),
                },
            ]
        );
    }

    /// What reaches Anthropic for each way an agent authenticates: the
    /// vault's key in its own header, the agent's other header gone, and
    /// an OAuth token's beta flag after the agent's own betas.
    #[test]
    fn an_anthropic_key_goes_on_whatever_header_the_agent_sent() {
        use hyper::header::HeaderValue;

        let agent_requests: [&[(&str, &str)]; 4] = [
            &[("x-api-key", "placeholder")],
            &[("authorization", "Bearer placeholder")],
            &[
                ("x-api-key", "placeholder"),
                ("authorization", "Bearer placeholder"),
            ],
            &[],
        ];
        for sent in agent_requests {
            let request = || {
                let mut headers = hyper::HeaderMap::new();
                for (name, value) in sent {
                    headers.insert(*name, HeaderValue::from_static(value));
                }
                headers.insert("anthropic-beta", HeaderValue::from_static("foo,bar"));
                headers
            };
            let apply = |value: &str| {
                let mut headers = request();
                let rule = crate::InjectionRule {
                    path_pattern: "*".to_string(),
                    injections: build_injections("anthropic", value, None, None),
                    secret: None,
                    llm: None,
                    service: None,
                    allow_plain_http: false,
                };
                crate::apply_injections(&mut headers, &mut "/v1/messages".to_string(), &[rule]);
                headers
            };

            let oauth = apply("sk-ant-oat01-token");
            assert_eq!(
                oauth["authorization"], "Bearer sk-ant-oat01-token",
                "{sent:?}"
            );
            assert!(oauth.get("x-api-key").is_none(), "{sent:?}");
            assert_eq!(
                oauth["anthropic-beta"], "foo,bar,oauth-2025-04-20",
                "{sent:?}"
            );

            let api_key = apply("sk-ant-api03-key");
            assert_eq!(api_key["x-api-key"], "sk-ant-api03-key", "{sent:?}");
            assert!(api_key.get("authorization").is_none(), "{sent:?}");
            assert_eq!(api_key["anthropic-beta"], "foo,bar", "{sent:?}");
        }
    }

    // ── build_injections: openai ───────────────────────────────────────

    #[test]
    fn build_injections_openai() {
        let injections = build_injections("openai", "sk-proj-abc123", None, None);
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer sk-proj-abc123".to_string().into(),
            }
        );
    }

    // ── build_injections: openai oauth ──────────────────────────────────

    #[test]
    fn build_injections_openai_oauth_valid() {
        let auth_json = r#"{"auth_mode":"chatgpt","tokens":{"access_token":"eyJhbGciOiJ","refresh_token":"rt_abc","account_id":"acc_123"},"last_refresh":"2025-01-01T00:00:00Z"}"#;
        let meta = serde_json::json!({"authMode": "oauth"});
        let injections = build_injections("openai", auth_json, None, Some(&meta));
        assert_eq!(injections.len(), 2);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer eyJhbGciOiJ".to_string().into(),
            }
        );
        assert_eq!(
            injections[1],
            Injection::SetHeader {
                name: "chatgpt-account-id".to_string(),
                value: "acc_123".to_string().into(),
            }
        );
    }

    #[test]
    fn build_injections_openai_oauth_missing_token() {
        let auth_json = r#"{"auth_mode":"chatgpt","tokens":{}}"#;
        let meta = serde_json::json!({"authMode": "oauth"});
        let injections = build_injections("openai", auth_json, None, Some(&meta));
        assert!(injections.is_empty());
    }

    // ── build_injections: generic ──────────────────────────────────────

    #[test]
    fn build_injections_generic_with_format() {
        let config = serde_json::json!({
            "headerName": "authorization",
            "valueFormat": "Bearer {value}"
        });
        let injections = build_injections("generic", "my-secret", Some(&config), None);
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "authorization".to_string(),
                value: "Bearer my-secret".to_string().into(),
            }
        );
    }

    #[test]
    fn build_injections_generic_without_format() {
        let config = serde_json::json!({
            "headerName": "x-custom-key"
        });
        let injections = build_injections("generic", "raw-value", Some(&config), None);
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetHeader {
                name: "x-custom-key".to_string(),
                value: "raw-value".to_string().into(),
            }
        );
    }

    #[test]
    fn build_injections_generic_missing_header_name() {
        let config = serde_json::json!({});
        let injections = build_injections("generic", "value", Some(&config), None);
        assert!(injections.is_empty());
    }

    #[test]
    fn build_injections_generic_no_config() {
        let injections = build_injections("generic", "value", None, None);
        assert!(injections.is_empty());
    }

    // ── build_injections: paramName ────────────────────────────────────

    #[test]
    fn build_injections_generic_param_name() {
        let config = serde_json::json!({ "paramName": "api_key" });
        let injections = build_injections("generic", "my-secret", Some(&config), None);
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetParam {
                name: "api_key".to_string(),
                value: "my-secret".to_string().into(),
            }
        );
    }

    #[test]
    fn build_injections_generic_param_name_with_format() {
        let config = serde_json::json!({ "paramName": "token", "paramFormat": "Bearer-{value}" });
        let injections = build_injections("generic", "my-secret", Some(&config), None);
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetParam {
                name: "token".to_string(),
                value: "Bearer-my-secret".to_string().into(),
            }
        );
    }

    #[test]
    fn build_injections_generic_header_takes_precedence_over_param() {
        let config = serde_json::json!({
            "headerName": "Authorization",
            "paramName": "api_key"
        });
        let injections = build_injections("generic", "my-secret", Some(&config), None);
        assert_eq!(injections.len(), 1);
        assert!(matches!(injections[0], Injection::SetHeader { .. }));
    }

    // ── build_injections: path ─────────────────────────────────────────

    #[test]
    fn build_injections_generic_path_template() {
        let config = serde_json::json!({ "pathTemplate": "/bot{value}" });
        let injections = build_injections("generic", "123:ABC", Some(&config), None);
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::SetPath {
                template: "/bot{value}".to_string(),
                value: "123:ABC".to_string().into(),
            }
        );
    }

    #[test]
    fn build_injections_generic_path_regex() {
        let config = serde_json::json!({
            "pathRegex": "^/bot[^/]+(/.*)?$",
            "pathReplacement": "/bot{value}$1"
        });
        let injections = build_injections("generic", "123:ABC", Some(&config), None);
        assert_eq!(injections.len(), 1);
        assert_eq!(
            injections[0],
            Injection::ReplacePathRegex {
                pattern: "^/bot[^/]+(/.*)?$".to_string(),
                replacement: "/bot{value}$1".to_string(),
                value: "123:ABC".to_string().into(),
            }
        );
    }

    /// Regex mode needs both keys; a lone `pathRegex` injects nothing.
    #[test]
    fn build_injections_generic_path_regex_missing_replacement() {
        let config = serde_json::json!({ "pathRegex": "^/x$" });
        let injections = build_injections("generic", "value", Some(&config), None);
        assert!(injections.is_empty());
    }

    // ── build_injections: unknown ──────────────────────────────────────

    #[test]
    fn build_injections_unknown_type() {
        let injections = build_injections("unknown", "value", None, None);
        assert!(injections.is_empty());
    }

    // ── secret_host_patterns (injection ⊆ enforcement, the OpenAI bypass) ────

    #[test]
    fn legacy_trailing_wildcard_secret_never_injects() {
        // The regression this guard exists for. A row like `*.notion.*` predates
        // the write-time validator, matches NOTHING under the single-`*`
        // matcher, and must keep injecting nowhere once the matcher learns
        // multi-wildcard patterns — otherwise a deploy would silently start
        // handing a live token to `notion.so`, `notion.com`, and any
        // `notion.<tld>` an attacker can register.
        for host in [
            "api.notion.so",
            "api.notion.com",
            "evil.notion.xyz",
            "www.notion.so",
        ] {
            assert!(
                !secret_injects_on_host("generic", "*.notion.*", None, host),
                "a trailing-wildcard pattern must never inject (host: {host})"
            );
        }
    }

    #[test]
    fn well_formed_patterns_still_inject() {
        // The guard is narrow: it refuses only the shape that names no owner.
        assert!(secret_injects_on_host(
            "generic",
            "*.notion.so",
            None,
            "api.notion.so"
        ));
        assert!(secret_injects_on_host(
            "generic",
            "*.s3.*.amazonaws.com",
            None,
            "bucket.s3.us-east-1.amazonaws.com"
        ));
        assert!(secret_injects_on_host("generic", "*", None, "anything.com"));
        assert!(secret_injects_on_host(
            "generic",
            "api.github.com",
            None,
            "api.github.com"
        ));
    }

    #[test]
    fn secret_host_patterns_openai_covers_all_its_hosts() {
        // One ChatGPT (OAuth-mode) credential is valid across api.openai.com,
        // ChatGPT, and the subdomains — enforcement must cover the whole set.
        let oauth = serde_json::json!({ "authMode": "oauth" });
        assert_eq!(
            secret_host_patterns("openai", "api.openai.com", Some(&oauth)),
            vec![
                "api.openai.com".to_string(),
                "chatgpt.com".to_string(),
                "*.chatgpt.com".to_string(),
                "*.openai.com".to_string(),
            ]
        );
    }

    #[test]
    fn secret_host_patterns_openai_api_key_stays_on_its_host() {
        // THE #490 REGRESSION GUARD: an API-key secret stored for
        // api.openai.com must NOT expand to *.openai.com — the expansion
        // injected `Authorization: Bearer sk-...` into auth.openai.com token
        // exchanges (401 invalid_client, breaking `codex login`) and sent the
        // key beyond its configured host.
        let api_key = serde_json::json!({ "authMode": "api-key" });
        assert_eq!(
            secret_host_patterns("openai", "api.openai.com", Some(&api_key)),
            vec!["api.openai.com".to_string()]
        );
        // No metadata ≡ api-key: `build_injections` injects such a secret as a
        // bearer API key, and the pre-authMode legacy rows are all API keys —
        // expanding them would recreate the same broken injection.
        assert_eq!(
            secret_host_patterns("openai", "api.openai.com", None),
            vec!["api.openai.com".to_string()]
        );
    }

    #[test]
    fn secret_host_patterns_openai_dedups_the_stored_host() {
        // Stored under chatgpt.com (Codex/OAuth mode): same set, no duplicate.
        let oauth = serde_json::json!({ "authMode": "oauth" });
        assert_eq!(
            secret_host_patterns("openai", "chatgpt.com", Some(&oauth)),
            vec![
                "chatgpt.com".to_string(),
                "api.openai.com".to_string(),
                "*.chatgpt.com".to_string(),
                "*.openai.com".to_string(),
            ]
        );
    }

    #[test]
    fn secret_host_patterns_other_types_are_just_their_host() {
        // No expansion for symmetric types — enforcement already == injection.
        assert_eq!(
            secret_host_patterns("anthropic", "api.anthropic.com", None),
            vec!["api.anthropic.com".to_string()]
        );
        assert_eq!(
            secret_host_patterns("generic", "internal.example.com", None),
            vec!["internal.example.com".to_string()]
        );
    }

    // ── secret_injects_on_host (the auth.openai.com carve-out) ──────────────

    #[test]
    fn openai_secrets_never_inject_on_the_oauth_token_service() {
        // Real Codex logins must reach auth.openai.com untouched — for BOTH
        // modes. OAuth-mode reaches it via *.openai.com and an injected Bearer
        // access token fails the exchange exactly like an API key does.
        let oauth = serde_json::json!({ "authMode": "oauth" });
        assert!(!secret_injects_on_host(
            "openai",
            "chatgpt.com",
            Some(&oauth),
            "auth.openai.com"
        ));
        let api_key = serde_json::json!({ "authMode": "api-key" });
        assert!(!secret_injects_on_host(
            "openai",
            "api.openai.com",
            Some(&api_key),
            "auth.openai.com"
        ));
        // Even a secret explicitly stored FOR auth.openai.com is refused: no
        // OpenAI credential shape authenticates there via headers.
        assert!(!secret_injects_on_host(
            "openai",
            "auth.openai.com",
            None,
            "auth.openai.com"
        ));
        // Case-insensitive like every host comparison on this path.
        assert!(!secret_injects_on_host(
            "openai",
            "chatgpt.com",
            Some(&oauth),
            "Auth.OpenAI.com"
        ));
    }

    #[test]
    fn secret_injects_on_host_matches_the_pattern_set_elsewhere() {
        let oauth = serde_json::json!({ "authMode": "oauth" });
        // OAuth-mode: the expanded set injects on the sibling hosts...
        assert!(secret_injects_on_host(
            "openai",
            "chatgpt.com",
            Some(&oauth),
            "api.openai.com"
        ));
        assert!(secret_injects_on_host(
            "openai",
            "chatgpt.com",
            Some(&oauth),
            "chatgpt.com"
        ));
        // ...api-key mode only on its stored host...
        let api_key = serde_json::json!({ "authMode": "api-key" });
        assert!(secret_injects_on_host(
            "openai",
            "api.openai.com",
            Some(&api_key),
            "api.openai.com"
        ));
        assert!(!secret_injects_on_host(
            "openai",
            "api.openai.com",
            Some(&api_key),
            "chatgpt.com"
        ));
        // ...and the carve-out is OpenAI-scoped: a generic secret a user
        // deliberately points at auth.openai.com still injects.
        assert!(secret_injects_on_host(
            "generic",
            "auth.openai.com",
            None,
            "auth.openai.com"
        ));
    }
}
