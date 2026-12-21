//! The routes only the API calls: a cache flush for a scope the API names,
//! a check of what the gateway would decide for one session's request, and
//! the held approvals of a workspace, read and decided in the name of a
//! person the API names.
//!
//! The caller is the API itself, proven by the shared secret
//! ([`InternalCaller`]). No key, session or session token is read here, so a
//! person's credential never has to travel from the API to the gateway.
//!
//! A flush names a scope the API already checked the person against. The
//! approvals routes go further, because a decision lets a held request
//! through: the gateway itself checks, on every call, that the named person
//! may act on the named workspace now. The secret proves the API, not the
//! person.
//!
//! Mounted outside the CORS layer: a browser gets no permission to send the
//! secret header from another origin.

use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use tracing::{info, info_span, warn, Instrument};

use approval::ApprovalDecision;
use context::auth::{person_may_use_workspace, InternalCaller};
use context::GatewayState;

/// The most workspaces one call may name. An organization is one call.
const MAX_WORKSPACES: usize = 500;
/// Longer than any id the product makes.
const MAX_ID_LENGTH: usize = 200;

/// Exactly one of the two. Unknown fields are refused, so a caller that
/// misnames a field flushes nothing and is told so.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FlushBody {
    #[serde(default)]
    workspace_ids: Vec<String>,
    #[serde(default)]
    organization_id: Option<String>,
}

pub(crate) fn failure(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(serde_json::json!({"error":{"code":code,"message":message,"details":[]}})),
    )
        .into_response()
}

pub(crate) fn usable_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= MAX_ID_LENGTH
}

/// `POST /internal/cache/invalidate`, body `{ "workspaceIds": [...] }` or
/// `{ "organizationId": "..." }`. Answers how many workspaces were flushed.
/// A workspace that does not exist is skipped: there is nothing of it to
/// flush, and the caller is the API, which does not need telling apart.
pub(crate) async fn invalidate_cache(
    _caller: InternalCaller,
    State(state): State<GatewayState>,
    body: Result<Json<FlushBody>, JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return failure(
            StatusCode::BAD_REQUEST,
            "INVALID_BODY",
            "Send workspaceIds or organizationId.",
        );
    };
    let by_organization = body.organization_id.is_some();
    if by_organization != body.workspace_ids.is_empty() {
        return failure(
            StatusCode::BAD_REQUEST,
            "INVALID_BODY",
            "Send exactly one of workspaceIds and organizationId.",
        );
    }
    if body.workspace_ids.len() > MAX_WORKSPACES
        || !body.workspace_ids.iter().all(|id| usable_id(id))
        || !body.organization_id.as_deref().is_none_or(usable_id)
    {
        return failure(
            StatusCode::BAD_REQUEST,
            "INVALID_BODY",
            "An id is not usable.",
        );
    }

    let span = info_span!(
        "cache_invalidate",
        auth_method = "internal",
        organization_id = body.organization_id.as_deref().unwrap_or(""),
    );
    async move {
        let pool = &state.policy_engine.pool;
        // (organization, workspace) of every workspace to flush.
        let mut targets: Vec<(String, String)> = Vec::new();
        if let Some(organization_id) = body.organization_id {
            match db::find_workspace_ids_by_organization(pool, &organization_id).await {
                Ok(ids) => targets.extend(ids.into_iter().map(|id| (organization_id.clone(), id))),
                Err(e) => {
                    warn!(error = %e, "internal flush: could not list the organization's workspaces");
                    return unavailable();
                }
            }
        }
        match db::find_workspace_orgs_by_ids(pool, &body.workspace_ids).await {
            Ok(found) => targets.extend(found),
            Err(e) => {
                warn!(error = %e, "internal flush: could not resolve the workspaces");
                return unavailable();
            }
        }
        for (organization_id, workspace_id) in &targets {
            crate::flush_scoped_cache(&state, organization_id, workspace_id).await;
        }
        info!(workspaces = targets.len(), "cache invalidated");
        Json(serde_json::json!({ "invalidated": targets.len() })).into_response()
    }
    .instrument(span)
    .await
}

fn unavailable() -> Response {
    failure(
        StatusCode::SERVICE_UNAVAILABLE,
        "UNAVAILABLE",
        "The flush could not run.",
    )
}

/// Longer than any method the gateway forwards.
const MAX_METHOD_LENGTH: usize = 16;
/// The longest address a check reads.
const MAX_URL_LENGTH: usize = 8192;

/// The agent session the API already proved, by id, and the request it asks about.
/// Never the session's token: the API holds its hash only, and the
/// check needs none.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CheckBody {
    organization_id: String,
    session_id: String,
    method: String,
    url: String,
    /// The service the request would name (`x-onecli-service-id`), if any.
    #[serde(default)]
    service_id: Option<String>,
}

/// The answer when the gateway did not decide: 503, and never a decision
/// a caller could read as a yes.
fn undecided(reason: &str) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(serde_json::json!({ "decision": "unknown", "reason": reason })),
    )
        .into_response()
}

/// `POST /internal/check`, body `{ organizationId, sessionId, method, url,
/// serviceId? }`. Answers what the gateway would decide for that request of
/// that agent, naming `serviceId` as the request's `x-onecli-service-id`
/// header would:
/// `{ decision, service?, rule?, reason, code?, url?, app? }`. `url` is the
/// link a person opens to fix it, the one the real request's error carries,
/// and `app` (`{ id, name }`) the app the request is for, when known. `code`
/// is the code the real request would be answered with, when it has one
/// ([`proxy::connect::check::CheckAnswer::code`]). Nothing is sent, no
/// credential is read, nothing is cached, no rate limit is counted and no
/// usage is counted ([`proxy::connect::check`]). An agent's checks have a
/// budget of their own ([`proxy::connect::check::budget_spent`]): past it
/// the answer is 429.
///
/// The session is read by its id inside the organization the API names, in
/// one query. An id of another organization's session answers 404, as an
/// unknown, ended or expired one does, and one whose starter may no longer
/// use the vault.
pub(crate) async fn check(
    _caller: InternalCaller,
    State(state): State<GatewayState>,
    body: Result<Json<CheckBody>, JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return failure(
            StatusCode::BAD_REQUEST,
            "INVALID_BODY",
            "Send organizationId, sessionId, method and url.",
        );
    };
    let method_usable = !body.method.is_empty()
        && body.method.len() <= MAX_METHOD_LENGTH
        && body.method.bytes().all(|b| b.is_ascii_alphabetic());
    if !usable_id(&body.organization_id)
        || !usable_id(&body.session_id)
        || body.service_id.as_deref().is_some_and(|id| !usable_id(id))
        || !method_usable
        || body.url.len() > MAX_URL_LENGTH
    {
        return failure(
            StatusCode::BAD_REQUEST,
            "INVALID_BODY",
            "An id, the method or the url is not usable.",
        );
    }

    let span = info_span!(
        "check",
        auth_method = "internal",
        organization_id = %body.organization_id,
        session_id = %body.session_id,
    );
    async move {
        let engine = &state.policy_engine;
        // As at CONNECT: a session works only while its starter may use the
        // vault. One that does not is answered like one that is not there.
        let session = match proxy::connect::live_session_by_id(
            &engine.pool,
            &body.organization_id,
            &body.session_id,
        )
        .await
        {
            Ok(Some(session)) => session,
            Ok(None) => {
                return failure(StatusCode::NOT_FOUND, "NOT_FOUND", "No such agent session.");
            }
            Err(e) => {
                warn!(error = %e, "internal check: could not read the session");
                return undecided("The agent session could not be read.");
            }
        };
        if let Some(retry_after_secs) = proxy::connect::check::budget_spent(
            &*state.cache,
            &session.organization_id,
            &session.id,
        )
        .await
        {
            let mut refused = failure(
                StatusCode::TOO_MANY_REQUESTS,
                "RATE_LIMITED",
                "Too many checks. Try again shortly.",
            );
            refused.headers_mut().insert(
                axum::http::header::RETRY_AFTER,
                axum::http::HeaderValue::from(retry_after_secs),
            );
            return refused;
        }
        let request = proxy::connect::check::CheckRequest {
            method: &body.method,
            url: &body.url,
            service_id: body.service_id.as_deref(),
        };
        match proxy::connect::check::check(engine, &session, &request).await {
            Ok(answer) => {
                info!(decision = answer.decision.as_str(), "checked");
                let mut out = serde_json::json!({
                    "decision": answer.decision.as_str(),
                    "reason": answer.reason,
                });
                if let Some(service) = answer.service {
                    out["service"] = serde_json::json!(service);
                }
                if let Some(rule) = answer.rule {
                    out["rule"] = serde_json::json!({ "id": rule.id, "name": rule.name });
                }
                if let Some(code) = answer.code {
                    out["code"] = serde_json::json!(code);
                }
                if let Some(url) = answer.url {
                    out["url"] = serde_json::json!(url);
                }
                if let Some(app) = answer.app {
                    out["app"] = serde_json::json!({ "id": app.id, "name": app.name });
                }
                Json(out).into_response()
            }
            Err(proxy::connect::check::CheckFailure::InvalidUrl) => failure(
                StatusCode::BAD_REQUEST,
                "INVALID_BODY",
                "The url must be an http or https address.",
            ),
            Err(proxy::connect::check::CheckFailure::Undecided(reason)) => {
                info!(decision = "unknown", "checked");
                undecided(reason)
            }
        }
    }
    .instrument(span)
    .await
}

// ── Held approvals, in a person's name ──────────────────────────────────

/// The workspace and the person the API acts for. Unknown fields are
/// refused, so a misnamed field reads nothing.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PendingQuery {
    workspace_id: String,
    user_id: String,
}

/// The same two names, and the decision.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DecideBody {
    workspace_id: String,
    user_id: String,
    decision: ApprovalDecision,
}

/// What the live check said about the person and the workspace.
enum Standing {
    Allowed,
    Refused,
    Unknown,
}

/// Ask, now, whether the person may act on the workspace. The answer to a
/// refusal is one answer whatever the reason, so the API learns nothing
/// about a workspace of another organization from it.
async fn standing(state: &GatewayState, user_id: &str, workspace_id: &str) -> Standing {
    match person_may_use_workspace(&state.policy_engine.pool, user_id, workspace_id).await {
        Ok(true) => Standing::Allowed,
        Ok(false) => {
            warn!(
                user_id = %user_id,
                workspace_id = %workspace_id,
                "internal approvals: the person may not act on the workspace"
            );
            Standing::Refused
        }
        Err(e) => {
            warn!(error = %e, "internal approvals: the access check failed");
            Standing::Unknown
        }
    }
}

fn refused() -> Response {
    failure(
        StatusCode::FORBIDDEN,
        "FORBIDDEN",
        "This person may not act on this vault.",
    )
}

fn check_failed() -> Response {
    failure(
        StatusCode::SERVICE_UNAVAILABLE,
        "UNAVAILABLE",
        "The access check could not run.",
    )
}

fn invalid_names() -> Response {
    failure(
        StatusCode::BAD_REQUEST,
        "INVALID_BODY",
        "Send workspaceId and userId.",
    )
}

/// `GET /internal/approvals/pending?workspaceId=&userId=`. The workspace's
/// held approvals right now, in the shape of `GET /v1/approvals/pending`.
/// Never a long poll: the API asks once and answers its own caller.
pub(crate) async fn pending_approvals(
    _caller: InternalCaller,
    State(state): State<GatewayState>,
    query: Result<Query<PendingQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return invalid_names();
    };
    if !usable_id(&query.workspace_id) || !usable_id(&query.user_id) {
        return invalid_names();
    }
    let span = info_span!(
        "approval_poll",
        workspace_id = %query.workspace_id,
        user_id = %query.user_id,
        auth_method = "internal",
    );
    async move {
        match standing(&state, &query.user_id, &query.workspace_id).await {
            Standing::Allowed => {}
            Standing::Refused => return refused(),
            Standing::Unknown => return check_failed(),
        }
        // The organization is part of the store's key: without it the list
        // would read as empty, which is not the same as nothing held.
        let organization_id = match db::find_organization_id_by_workspace(
            &state.policy_engine.pool,
            &query.workspace_id,
        )
        .await
        {
            Ok(Some(organization_id)) => organization_id,
            Ok(None) => return refused(),
            Err(e) => {
                warn!(error = %e, "internal approvals: could not resolve the workspace");
                return check_failed();
            }
        };
        let pending = state
            .approval_store
            .list_pending(&organization_id, &query.workspace_id)
            .await;
        info!(count = pending.len(), "approval poll completed");
        crate::pending_answer(&pending).into_response()
    }
    .instrument(span)
    .await
}

/// `POST /internal/approvals/{id}/decision`, body
/// `{ "workspaceId", "userId", "decision" }`. Decides one held approval of
/// that workspace in that person's name: the held request and its log row
/// record the person, as a decision made with their own key does.
pub(crate) async fn decide_approval(
    _caller: InternalCaller,
    State(state): State<GatewayState>,
    Path(approval_id): Path<String>,
    body: Result<Json<DecideBody>, JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return failure(
            StatusCode::BAD_REQUEST,
            "INVALID_BODY",
            "Send workspaceId, userId and decision.",
        );
    };
    if !usable_id(&body.workspace_id) || !usable_id(&body.user_id) || !usable_id(&approval_id) {
        return failure(
            StatusCode::BAD_REQUEST,
            "INVALID_BODY",
            "An id is not usable.",
        );
    }
    let span = info_span!(
        "approval_decision",
        workspace_id = %body.workspace_id,
        user_id = %body.user_id,
        auth_method = "internal",
        approval_id = %approval_id,
    );
    async move {
        match standing(&state, &body.user_id, &body.workspace_id).await {
            Standing::Allowed => {}
            Standing::Refused => return refused(),
            Standing::Unknown => return check_failed(),
        }
        crate::deliver_decision(
            &state,
            &body.workspace_id,
            body.user_id,
            &approval_id,
            body.decision,
        )
        .await
        .into_response()
    }
    .instrument(span)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_check_body_takes_the_four_fields_and_no_other() {
        let good =
            r#"{"organizationId":"o","sessionId":"a","method":"GET","url":"https://x.test/"}"#;
        assert!(serde_json::from_str::<CheckBody>(good).is_ok());
        for bad in [
            r#"{"sessionId":"a","method":"GET","url":"https://x.test/"}"#,
            r#"{"organizationId":"o","sessionId":"a","method":"GET","url":"https://x.test/","token":"t"}"#,
            r#"{"organizationId":"o","sessionId":"a","method":"GET","url":"https://x.test/","workspaceId":"w"}"#,
        ] {
            assert!(serde_json::from_str::<CheckBody>(bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn an_undecided_check_is_503_and_never_a_decision_word() {
        let response = undecided("This agent session's rules could not be read.");
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let bytes = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["decision"], "unknown");
        assert_eq!(
            body["reason"],
            "This agent session's rules could not be read."
        );
    }
}
