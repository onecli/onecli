//! The API's door to the vaults' sources: connect, disconnect, status,
//! entries and check, for one vault and one provider.
//!
//! The caller is the API, proven by the shared secret ([`InternalCaller`]).
//! Every body names the organization, the vault and the provider, and the
//! gateway fences again: a vault outside the named organization is answered
//! as one that does not exist. Answers carry fixed words only: never a
//! provider's own text, never an echo of the input, never a value.
//!
//! A connect or disconnect flushes the vault's cached CONNECT answers on
//! this instance and signals the others. Other instances drop their own
//! session of the vault on its next use, when the row no longer matches.

use std::future::Future;

use axum::extract::rejection::JsonRejection;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use tracing::{info, info_span, warn, Instrument};

use context::auth::InternalCaller;
use context::GatewayState;
use external_source::{EntryQuery, ExternalSourceService, SourceError};

use crate::internal::{failure, usable_id};

/// The door's routes, for the gateway's router.
pub(crate) fn routes() -> Router<GatewayState> {
    Router::new()
        .route("/internal/sources/connect", post(connect))
        .route("/internal/sources/disconnect", post(disconnect))
        .route("/internal/sources/status", post(status))
        .route("/internal/sources/entries", post(entries))
        .route("/internal/sources/check", post(check))
}

/// The longest parent id an entries call takes.
const MAX_PARENT: usize = 1024;
/// The longest search an entries call takes.
const MAX_SEARCH: usize = 253;
/// The longest reference a check takes.
const MAX_REF: usize = 2048;

/// The scope every call names.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ScopeBody {
    organization_id: String,
    vault_id: String,
    provider: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ConnectBody {
    organization_id: String,
    vault_id: String,
    provider: String,
    /// The provider's own shape, checked by the provider.
    params: serde_json::Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EntriesBody {
    organization_id: String,
    vault_id: String,
    provider: String,
    #[serde(default)]
    parent: Option<String>,
    #[serde(default)]
    search: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CheckBody {
    organization_id: String,
    vault_id: String,
    provider: String,
    #[serde(rename = "ref")]
    source_ref: String,
}

/// A body the door cannot use.
fn invalid_body() -> Response {
    failure(
        StatusCode::BAD_REQUEST,
        "INVALID_BODY",
        "Send organizationId, vaultId, provider and the call's own fields.",
    )
}

/// The answer for a failed source call.
fn source_failure(error: SourceError) -> Response {
    let (status, code) = match error {
        SourceError::InvalidParams => (StatusCode::BAD_REQUEST, "INVALID_BODY"),
        SourceError::UnknownProvider => (StatusCode::UNPROCESSABLE_ENTITY, "UNKNOWN_PROVIDER"),
        SourceError::Rejected => (StatusCode::UNPROCESSABLE_ENTITY, "CONNECTION_REJECTED"),
        SourceError::NotSupported => (StatusCode::UNPROCESSABLE_ENTITY, "NOT_SUPPORTED"),
        SourceError::InvalidRef => (StatusCode::UNPROCESSABLE_ENTITY, "INVALID_REF"),
        SourceError::NotHeaderSafe => (StatusCode::UNPROCESSABLE_ENTITY, "NOT_HEADER_SAFE"),
        SourceError::NotConnected => (StatusCode::NOT_FOUND, "NOT_CONNECTED"),
        SourceError::NotFound => (StatusCode::NOT_FOUND, "NOT_FOUND"),
        SourceError::RateLimited => (StatusCode::TOO_MANY_REQUESTS, "RATE_LIMITED"),
        SourceError::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "UNAVAILABLE"),
    };
    failure(status, code, error.message())
}

/// The organization, vault and provider every call names.
#[derive(Clone, Copy)]
struct Scope<'a> {
    organization_id: &'a str,
    vault_id: &'a str,
    provider: &'a str,
}

impl<'a> Scope<'a> {
    fn of(organization_id: &'a str, vault_id: &'a str, provider: &'a str) -> Self {
        Self {
            organization_id,
            vault_id,
            provider,
        }
    }
}

/// Run one call inside its scope: in the call's span, and only once the
/// scope passes the fence. Usable ids, then a provider the build has, then
/// a vault in the named organization, answered in that order, so the API
/// learns nothing about a vault of another organization. `run` is not
/// polled when the fence refuses.
async fn in_scope(
    state: &GatewayState,
    call: &'static str,
    scope: Scope<'_>,
    run: impl Future<Output = Response>,
) -> Response {
    let span = info_span!(
        "internal_sources",
        call,
        auth_method = "internal",
        organization_id = %scope.organization_id,
        vault_id = %scope.vault_id,
        provider = %scope.provider,
    );
    async {
        if let Some(refused) = refusal(state, scope).await {
            return refused;
        }
        run.await
    }
    .instrument(span)
    .await
}

/// The fence: the answer that refuses `scope`, or `None` when it passes.
async fn refusal(state: &GatewayState, scope: Scope<'_>) -> Option<Response> {
    if ![scope.organization_id, scope.vault_id, scope.provider]
        .into_iter()
        .all(usable_id)
    {
        return Some(invalid_body());
    }
    if let Err(error) = sources(state).provider(scope.provider) {
        return Some(source_failure(error));
    }
    match db::vault_in_organization(
        &state.policy_engine.pool,
        scope.organization_id,
        scope.vault_id,
    )
    .await
    {
        Ok(true) => None,
        Ok(false) => Some(failure(
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            "No such vault.",
        )),
        Err(e) => {
            warn!(error = %e, "internal sources: could not read the vault");
            Some(source_failure(SourceError::Unavailable))
        }
    }
}

fn sources(state: &GatewayState) -> &ExternalSourceService {
    &state.policy_engine.sources
}

/// `POST /internal/sources/connect`: `{ name }`.
pub(crate) async fn connect(
    _caller: InternalCaller,
    State(state): State<GatewayState>,
    body: Result<Json<ConnectBody>, JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return invalid_body();
    };
    let scope = Scope::of(&body.organization_id, &body.vault_id, &body.provider);
    in_scope(&state, "connect", scope, async {
        match sources(&state)
            .connect(scope.vault_id, scope.provider, &body.params)
            .await
        {
            Ok(connected) => {
                crate::flush_scoped_cache(&state, scope.organization_id, scope.vault_id).await;
                info!("source connected");
                Json(connected).into_response()
            }
            Err(error) => source_failure(error),
        }
    })
    .await
}

/// `POST /internal/sources/disconnect`: `{ disconnected }`.
pub(crate) async fn disconnect(
    _caller: InternalCaller,
    State(state): State<GatewayState>,
    body: Result<Json<ScopeBody>, JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return invalid_body();
    };
    let scope = Scope::of(&body.organization_id, &body.vault_id, &body.provider);
    in_scope(&state, "disconnect", scope, async {
        match sources(&state)
            .disconnect(scope.vault_id, scope.provider)
            .await
        {
            Ok(disconnected) => {
                crate::flush_scoped_cache(&state, scope.organization_id, scope.vault_id).await;
                info!(disconnected, "source disconnected");
                Json(serde_json::json!({ "disconnected": disconnected })).into_response()
            }
            Err(error) => source_failure(error),
        }
    })
    .await
}

/// `POST /internal/sources/status`: `{ connected, problem }`.
pub(crate) async fn status(
    _caller: InternalCaller,
    State(state): State<GatewayState>,
    body: Result<Json<ScopeBody>, JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return invalid_body();
    };
    let scope = Scope::of(&body.organization_id, &body.vault_id, &body.provider);
    in_scope(&state, "status", scope, async {
        match sources(&state).status(scope.vault_id, scope.provider).await {
            Ok(status) => Json(status).into_response(),
            Err(error) => source_failure(error),
        }
    })
    .await
}

/// `POST /internal/sources/entries`: `{ entries }`, names only.
pub(crate) async fn entries(
    _caller: InternalCaller,
    State(state): State<GatewayState>,
    body: Result<Json<EntriesBody>, JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return invalid_body();
    };
    let within = |field: &Option<String>, max: usize| {
        field
            .as_deref()
            .is_none_or(|v| (1..=max).contains(&v.chars().count()))
    };
    if !within(&body.parent, MAX_PARENT) || !within(&body.search, MAX_SEARCH) {
        return invalid_body();
    }
    let scope = Scope::of(&body.organization_id, &body.vault_id, &body.provider);
    in_scope(&state, "entries", scope, async {
        let query = EntryQuery {
            parent: body.parent.as_deref(),
            search: body.search.as_deref(),
        };
        match sources(&state)
            .entries(scope.vault_id, scope.provider, query)
            .await
        {
            Ok(entries) => {
                info!(count = entries.len(), "source entries listed");
                Json(serde_json::json!({ "entries": entries })).into_response()
            }
            Err(error) => source_failure(error),
        }
    })
    .await
}

/// `POST /internal/sources/check`: `{ result }`. Never the value, its
/// length or any part of it.
pub(crate) async fn check(
    _caller: InternalCaller,
    State(state): State<GatewayState>,
    body: Result<Json<CheckBody>, JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return invalid_body();
    };
    if body.source_ref.is_empty() || body.source_ref.len() > MAX_REF {
        return invalid_body();
    }
    let scope = Scope::of(&body.organization_id, &body.vault_id, &body.provider);
    in_scope(&state, "check", scope, async {
        match sources(&state)
            .check(scope.vault_id, scope.provider, &body.source_ref)
            .await
        {
            Ok(result) => {
                info!(result = ?result, "source reference checked");
                Json(serde_json::json!({ "result": result })).into_response()
            }
            Err(error) => source_failure(error),
        }
    })
    .await
}

#[cfg(test)]
#[path = "internal_sources_tests.rs"]
pub(crate) mod tests;
