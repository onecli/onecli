//! Axum handlers for vault operations (pair, status, disconnect).
//!
//! All handlers require `AuthUser` — authentication is enforced by the extractor
//! before the handler runs. Provider is specified in the URL path.
//!
//! Pair and disconnect change which credential a workspace's vault serves, so
//! both flush the workspace's cached CONNECT resolutions (which hold resolved
//! values) — see [`crate::flush_workspace_cache`].

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use tracing::{info_span, warn, Instrument};

use context::auth::AuthUser;
use context::GatewayState;
use external_source::ExternalSourceError;

use crate::flush_workspace_cache;

/// POST /v1/vault/:provider/pair
/// Body: provider-specific JSON (e.g. `{ psk_hex, fingerprint_hex }` for Bitwarden)
pub async fn external_source_pair(
    auth: AuthUser,
    State(state): State<GatewayState>,
    Path(provider): Path<String>,
    Json(params): Json<serde_json::Value>,
) -> impl IntoResponse {
    let span = info_span!("vault_pair", workspace_id = %auth.workspace_id, provider = %provider);
    async move {
        match state
            .external_source_service
            .pair(&auth.workspace_id, &provider, &params)
            .await
        {
            Ok(result) => {
                flush_workspace_cache(&state, &auth.workspace_id).await;
                (
                    StatusCode::OK,
                    Json(serde_json::json!({
                        "status": "paired",
                        "display_name": result.display_name,
                    })),
                )
            }
            Err(e) => {
                warn!(error = %e, "vault pair failed");
                (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({"error": e.to_string()})),
                )
            }
        }
    }
    .instrument(span)
    .await
}

/// GET /v1/vault/:provider/status
pub async fn external_source_status(
    auth: AuthUser,
    State(state): State<GatewayState>,
    Path(provider): Path<String>,
) -> impl IntoResponse {
    let span = info_span!("vault_status", workspace_id = %auth.workspace_id, provider = %provider);
    async move {
        match state
            .external_source_service
            .status(&auth.workspace_id, &provider)
            .await
        {
            Some(status) => (
                StatusCode::OK,
                Json(serde_json::json!({
                    "connected": status.connected,
                    "name": status.name,
                    "status_data": status.status_data,
                })),
            ),
            None => (
                StatusCode::OK,
                Json(serde_json::json!({
                    "connected": false,
                    "name": null,
                    "status_data": null,
                })),
            ),
        }
    }
    .instrument(span)
    .await
}

/// DELETE /v1/vault/:provider/pair
pub async fn external_source_disconnect(
    auth: AuthUser,
    State(state): State<GatewayState>,
    Path(provider): Path<String>,
) -> impl IntoResponse {
    let span =
        info_span!("vault_disconnect", workspace_id = %auth.workspace_id, provider = %provider);
    async move {
        match state
            .external_source_service
            .disconnect(&auth.workspace_id, &provider)
            .await
        {
            Ok(()) => {
                flush_workspace_cache(&state, &auth.workspace_id).await;
                (
                    StatusCode::OK,
                    Json(serde_json::json!({"status": "disconnected"})),
                )
            }
            Err(e) => {
                warn!(error = %e, "vault disconnect failed");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({"error": e.to_string()})),
                )
            }
        }
    }
    .instrument(span)
    .await
}

// ── 1Password picker (browse vaults → items → fields) ──────────────────
// The browser drives the secret dialog's value picker through these; the SA
// token and field values never leave the gateway / Node boundary.

/// GET /v1/vault/onepassword/vaults
pub async fn external_source_op_vaults(
    auth: AuthUser,
    State(state): State<GatewayState>,
) -> Result<impl IntoResponse, ExternalSourceError> {
    let vaults = state
        .policy_engine
        .onepassword
        .list_vaults(&auth.workspace_id)
        .await?;
    Ok(Json(vaults))
}

/// GET /v1/vault/onepassword/vaults/:vaultId/items
pub async fn external_source_op_items(
    auth: AuthUser,
    State(state): State<GatewayState>,
    Path(vault_id): Path<String>,
) -> Result<impl IntoResponse, ExternalSourceError> {
    let items = state
        .policy_engine
        .onepassword
        .list_items(&auth.workspace_id, &vault_id)
        .await?;
    Ok(Json(items))
}

/// GET /v1/vault/onepassword/items/:vaultId/:itemId/fields
pub async fn external_source_op_fields(
    auth: AuthUser,
    State(state): State<GatewayState>,
    Path((vault_id, item_id)): Path<(String, String)>,
) -> Result<impl IntoResponse, ExternalSourceError> {
    let fields = state
        .policy_engine
        .onepassword
        .list_fields(&auth.workspace_id, &vault_id, &item_id)
        .await?;
    Ok(Json(fields))
}

// ── Keeper picker (browse records -> fields) ─────────────────────────────
// The browser drives the secret dialog's value picker through these; the KSM
// config and field values never leave the gateway / Node boundary.

/// GET /v1/vault/keepersecurity/records
pub async fn external_source_keepersecurity_records(
    auth: AuthUser,
    State(state): State<GatewayState>,
) -> Result<impl IntoResponse, ExternalSourceError> {
    let records = state
        .policy_engine
        .keepersecurity
        .list_records(&auth.workspace_id)
        .await?;
    Ok(Json(records))
}

/// GET /v1/vault/keepersecurity/records/:recordUid/fields
pub async fn external_source_keepersecurity_fields(
    auth: AuthUser,
    State(state): State<GatewayState>,
    Path(record_uid): Path<String>,
) -> Result<impl IntoResponse, ExternalSourceError> {
    let fields = state
        .policy_engine
        .keepersecurity
        .list_fields(&auth.workspace_id, &record_uid)
        .await?;
    Ok(Json(fields))
}
