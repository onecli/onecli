//! The approvals routes the API calls in an agent session's name: the
//! session's own waiting calls, the outcome of one, and the cancel of one.
//!
//! The caller is the API itself, proven by the shared secret
//! ([`InternalCaller`]). It names a vault and a session, and no person: a
//! session a machine started reads its own calls too. The secret proves the
//! API, not the session, so the gateway checks on every call that the
//! session is live in that vault now.
//!
//! Every read is of that organization, that vault and that session. An id
//! of another vault or another session is an id that is not there: it
//! answers 404, as an unknown id does.

use std::collections::BTreeMap;
use std::time::Duration;

use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Json, Router};
use base64::Engine as _;
use tracing::{info, info_span, warn, Instrument};

use approval::kept::{Outcome, Settled};
use approval::{format_unix_ts, pending_approval_row, ApprovalStore, PendingApproval};
use context::auth::InternalCaller;
use context::GatewayState;
use crypto::CryptoService;
use proxy::connect::SessionNow;
use proxy::kept::{Answer, Cancel, Standing};

use crate::address_form;
use crate::internal::{failure, usable_id};

/// The longest one read of an outcome is held open, in seconds.
const WAIT_MAX_SECS: u8 = 30;

pub(crate) fn routes() -> Router<GatewayState> {
    Router::new()
        .route("/internal/approvals/session", get(session_approvals))
        .route("/internal/approvals/{id}/outcome", get(approval_outcome))
        .route("/internal/approvals/{id}", delete(cancel_approval))
}

/// The vault and the session the API acts for. Unknown fields are refused,
/// so a misnamed field reads nothing.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SessionQuery {
    workspace_id: String,
    session_id: String,
}

/// The same two names, and how long to hold the read open.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OutcomeQuery {
    workspace_id: String,
    session_id: String,
    /// Seconds, up to [`WAIT_MAX_SECS`].
    #[serde(default)]
    wait: u8,
}

fn invalid_query(message: &str) -> Response {
    failure(StatusCode::BAD_REQUEST, "INVALID_QUERY", message)
}

fn not_found() -> Response {
    failure(
        StatusCode::NOT_FOUND,
        "NOT_FOUND",
        "No such call of this session.",
    )
}

/// The store could not be asked. Never answered as a call that is not
/// there, or as a session with nothing waiting: the call may wait still.
fn store_unread(error: &anyhow::Error) -> Response {
    warn!(error = ?error, "session approvals: the store could not be read");
    unread()
}

fn unread() -> Response {
    failure(
        StatusCode::SERVICE_UNAVAILABLE,
        "UNAVAILABLE",
        "The session's calls could not be read. Ask again.",
    )
}

// ── The session, checked ───────────────────────────────────────────────

/// A session the gateway found live in the vault the API named, with the
/// organization of both. Every read below is of these three.
struct Scope {
    organization_id: String,
    workspace_id: String,
    session_id: String,
}

/// Why a named session is not served.
enum Unserved {
    /// It is not live in that vault: over, paused, of another vault, or the
    /// vault is not there.
    NotLive,
    /// The check could not run.
    Unknown,
}

impl IntoResponse for Unserved {
    fn into_response(self) -> Response {
        match self {
            // One answer whatever the reason, so the API learns nothing
            // about a vault or a session of another organization from it.
            Self::NotLive => failure(
                StatusCode::FORBIDDEN,
                "FORBIDDEN",
                "This agent session is not live in this vault.",
            ),
            Self::Unknown => failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "UNAVAILABLE",
                "The session check could not run.",
            ),
        }
    }
}

/// What a read of the session says about serving it in `workspace_id`.
fn live_in(session: anyhow::Result<SessionNow>, workspace_id: &str) -> Result<(), Unserved> {
    match session {
        Ok(SessionNow::Live(row)) if row.workspace_id == workspace_id => Ok(()),
        Ok(SessionNow::Live(_) | SessionNow::Paused | SessionNow::Over) => Err(Unserved::NotLive),
        Err(error) => {
            warn!(%error, "session approvals: could not read the session");
            Err(Unserved::Unknown)
        }
    }
}

/// Ask, now, whether the session is live in the vault.
async fn scope(
    state: &GatewayState,
    workspace_id: String,
    session_id: String,
) -> Result<Scope, Unserved> {
    let pool = &state.policy_engine.pool;
    // The organization is part of the store's key, and of the session's.
    let organization_id = match db::find_organization_id_by_workspace(pool, &workspace_id).await {
        Ok(Some(organization_id)) => organization_id,
        Ok(None) => return Err(Unserved::NotLive),
        Err(error) => {
            warn!(%error, "session approvals: could not resolve the vault");
            return Err(Unserved::Unknown);
        }
    };
    live_in(
        proxy::connect::session_now(pool, &organization_id, &session_id).await,
        &workspace_id,
    )?;
    Ok(Scope {
        organization_id,
        workspace_id,
        session_id,
    })
}

// ── The session's waiting calls ────────────────────────────────────────

/// The calls of the session that wait for a person or are being sent, kept
/// and held alike. `Err`: the store could not be asked, which is not a
/// session with nothing waiting.
async fn waiting_of(
    store: &dyn ApprovalStore,
    scope: &Scope,
) -> anyhow::Result<Vec<PendingApproval>> {
    let mut waiting = store
        .try_list_pending(&scope.organization_id, &scope.workspace_id)
        .await?;
    waiting.retain(|card| card.session_id == scope.session_id);
    Ok(waiting)
}

/// `GET /internal/approvals/session?workspaceId=&sessionId=`. That
/// session's waiting calls right now, each in the row shape of
/// `GET /internal/approvals/pending`. Never a long poll.
async fn session_approvals(
    _caller: InternalCaller,
    State(state): State<GatewayState>,
    query: Result<Query<SessionQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return invalid_query("Send workspaceId and sessionId.");
    };
    if !usable_id(&query.workspace_id) || !usable_id(&query.session_id) {
        return invalid_query("An id is not usable.");
    }
    let span = info_span!(
        "approval_session_list",
        workspace_id = %query.workspace_id,
        session_id = %query.session_id,
        auth_method = "internal",
    );
    async move {
        let scope = match scope(&state, query.workspace_id, query.session_id).await {
            Ok(scope) => scope,
            Err(unserved) => return unserved.into_response(),
        };
        let waiting = match waiting_of(&*state.approval_store, &scope).await {
            Ok(waiting) => waiting,
            Err(error) => return store_unread(&error),
        };
        info!(count = waiting.len(), "session approvals listed");
        Json(serde_json::json!({
            "requests": waiting.iter().map(pending_approval_row).collect::<Vec<_>>(),
        }))
        .into_response()
    }
    .instrument(span)
    .await
}

// ── The outcome of one call ────────────────────────────────────────────

/// How an answer's body is written in JSON.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum BodyEncoding {
    Utf8,
    Base64,
}

/// The answer a kept call got, as its agent reads it.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AnswerBody {
    status: u16,
    /// Lower-case names. Several values of one name are joined with `, `.
    headers: BTreeMap<String, String>,
    /// The text, or base64 of a body that is not text ([`reads_as_text`]).
    /// Empty when the body was not kept.
    body: String,
    body_encoding: BodyEncoding,
    body_kept: bool,
}

/// Whether a body goes into JSON as the text it is. Text with a control
/// character in it does not: JSON spells each in six bytes, so a body full
/// of them would reach its reader six times its size, where base64 adds a
/// third. A tab and the ends of lines are text.
fn reads_as_text(text: &str) -> bool {
    !text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
}

impl AnswerBody {
    fn of(answer: Answer) -> Self {
        let mut headers = HeaderMap::new();
        for header in &answer.headers {
            if let (Ok(name), Ok(value)) = (
                HeaderName::from_bytes(header.name.as_bytes()),
                HeaderValue::from_bytes(&header.value),
            ) {
                headers.append(name, value);
            }
        }
        // An answer to the address form is stored as the service sent it:
        // its links go through the gateway for whoever reads it, as they do
        // on the connection.
        if let Some(address) = &answer.address {
            address_form::rewrite_response_headers(&mut headers, &address.base, &address.upstream);
        }
        let mut joined: BTreeMap<String, String> = BTreeMap::new();
        for (name, value) in &headers {
            // A value that is not text has no place in a JSON string.
            let Ok(text) = std::str::from_utf8(value.as_bytes()) else {
                continue;
            };
            joined
                .entry(name.as_str().to_string())
                .and_modify(|all| {
                    all.push_str(", ");
                    all.push_str(text);
                })
                .or_insert_with(|| text.to_string());
        }
        let text = String::from_utf8(answer.body)
            .map_err(std::string::FromUtf8Error::into_bytes)
            .and_then(|text| {
                if reads_as_text(&text) {
                    Ok(text)
                } else {
                    Err(text.into_bytes())
                }
            });
        let (body, body_encoding) = match text {
            Ok(text) => (text, BodyEncoding::Utf8),
            Err(bytes) => (
                base64::engine::general_purpose::STANDARD.encode(bytes),
                BodyEncoding::Base64,
            ),
        };
        Self {
            status: answer.status,
            headers: joined,
            body,
            body_encoding,
            body_kept: answer.body_kept,
        }
    }
}

/// One kept call with its outcome, as the API reads it.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct OutcomeBody {
    id: String,
    state: &'static str,
    method: String,
    host: String,
    path: String,
    created_at: String,
    /// Waiting or being sent: when it can no longer be approved. Settled:
    /// when this record is dropped.
    expires_at: String,
    /// The same call sent again gets this answer every time until
    /// `expires_at`, or until its agent drops it
    /// ([`Settled::read_again`]).
    read_again: bool,
    answer: Option<AnswerBody>,
}

/// `standing` when it is a kept call of this session in this vault. A held
/// call is not one: its answer comes on its own open connection.
fn own(standing: Standing, scope: &Scope) -> Option<Standing> {
    let (organization_id, workspace_id, session_id, kept) = match &standing {
        Standing::Open(card) => (
            &card.organization_id,
            &card.workspace_id,
            &card.session_id,
            card.kept.is_some(),
        ),
        Standing::Settled(settled) => (
            &settled.organization_id,
            &settled.workspace_id,
            &settled.session_id,
            true,
        ),
    };
    (kept
        && *organization_id == scope.organization_id
        && *workspace_id == scope.workspace_id
        && *session_id == scope.session_id)
        .then_some(standing)
}

/// The state and the answer of a settled call. This is its agent reading
/// how it ended, as on a connection (`proxy::kept::told`): an outcome that
/// is told once is collected, and the same call sent after that is a new
/// call. The record stays, so reading it again answers the same.
///
/// `Err`: the store could not be asked for the answer, and nothing was
/// told.
async fn settled_outcome(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    settled: &Settled,
) -> anyhow::Result<(&'static str, Option<AnswerBody>)> {
    Ok(match settled.outcome {
        Outcome::Answered => match proxy::kept::read_answer(store, crypto, settled).await? {
            Some(answer) => (settled.outcome.as_str(), Some(AnswerBody::of(answer))),
            // It was sent and answered, and the answer cannot be read.
            None => (Outcome::Unknown.as_str(), None),
        },
        Outcome::Unknown | Outcome::Denied | Outcome::Expired => {
            proxy::kept::told(store, settled).await;
            (settled.outcome.as_str(), None)
        }
        Outcome::Cancelled | Outcome::CommandApproved => (settled.outcome.as_str(), None),
    })
}

/// The kept call `id` of the session with its outcome, read once its state
/// changes or `wait` is over. `None`: no such call of this session. `Err`:
/// the store could not be asked.
async fn outcome_of(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    scope: &Scope,
    id: &str,
    wait: Duration,
) -> anyhow::Result<Option<OutcomeBody>> {
    let (organization_id, workspace_id) = (&scope.organization_id, &scope.workspace_id);
    // Read before any wait, so an id that is not this session's never
    // holds a connection open.
    let first = proxy::kept::standing(store, organization_id, workspace_id, id).await?;
    let Some(first) = first.and_then(|standing| own(standing, scope)) else {
        return Ok(None);
    };
    let now = if matches!(first, Standing::Open(_)) && !wait.is_zero() {
        let word = first.word();
        let changed = proxy::kept::standing_when(
            store,
            organization_id,
            workspace_id,
            id,
            wait,
            |standing| standing.word() != word,
        )
        .await?;
        let Some(now) = changed.and_then(|standing| own(standing, scope)) else {
            return Ok(None);
        };
        now
    } else {
        first
    };
    let state = now.word();
    Ok(Some(match now {
        Standing::Open(card) => OutcomeBody {
            id: card.id,
            state,
            method: card.method,
            host: card.host,
            path: card.path,
            created_at: format_unix_ts(card.created_at),
            expires_at: format_unix_ts(card.expires_at),
            read_again: false,
            answer: None,
        },
        Standing::Settled(settled) => {
            let (state, answer) = settled_outcome(store, crypto, &settled).await?;
            OutcomeBody {
                // Only while the same call would still find it: not once its
                // agent dropped it, and not when its answer cannot be read.
                read_again: settled.read_again && !settled.collected && answer.is_some(),
                id: settled.id,
                state,
                method: settled.method,
                host: settled.host,
                path: settled.path,
                created_at: format_unix_ts(settled.created_at),
                expires_at: format_unix_ts(settled.expires_at),
                answer,
            }
        }
    }))
}

/// `GET /internal/approvals/{id}/outcome?workspaceId=&sessionId=&wait=`.
/// One kept call of that session with its outcome. While the call waits or
/// is being sent the read is held open up to `wait` seconds (0 when left
/// out), and answers as soon as its state changes.
async fn approval_outcome(
    _caller: InternalCaller,
    State(state): State<GatewayState>,
    Path(approval_id): Path<String>,
    query: Result<Query<OutcomeQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return invalid_query("Send workspaceId, sessionId and a wait of 0 to 30.");
    };
    if !usable_id(&query.workspace_id) || !usable_id(&query.session_id) || !usable_id(&approval_id)
    {
        return invalid_query("An id is not usable.");
    }
    if query.wait > WAIT_MAX_SECS {
        return invalid_query("The wait is 0 to 30 seconds.");
    }
    let span = info_span!(
        "approval_outcome",
        workspace_id = %query.workspace_id,
        session_id = %query.session_id,
        auth_method = "internal",
        approval_id = %approval_id,
    );
    async move {
        let scope = match scope(&state, query.workspace_id, query.session_id).await {
            Ok(scope) => scope,
            Err(unserved) => return unserved.into_response(),
        };
        let outcome = outcome_of(
            &*state.approval_store,
            &state.policy_engine.crypto,
            &scope,
            &approval_id,
            Duration::from_secs(u64::from(query.wait)),
        )
        .await;
        match outcome {
            Ok(Some(outcome)) => {
                info!(state = outcome.state, "approval outcome read");
                Json(outcome).into_response()
            }
            Ok(None) => {
                info!(state = "not_found", "approval outcome read");
                not_found()
            }
            Err(error) => store_unread(&error),
        }
    }
    .instrument(span)
    .await
}

// ── The cancel of one call ─────────────────────────────────────────────

/// What a cancel answers the API.
fn cancel_answer(cancel: Cancel) -> Response {
    match cancel {
        Cancel::Now => Json(serde_json::json!({ "cancelled": "now" })).into_response(),
        Cancel::Already => Json(serde_json::json!({ "cancelled": "already" })).into_response(),
        Cancel::Dropped => Json(serde_json::json!({ "cancelled": "dropped" })).into_response(),
        Cancel::NotFound => not_found(),
        Cancel::Conflict => failure(
            StatusCode::CONFLICT,
            "CONFLICT",
            "This call is being sent, or it already ended another way.",
        ),
        Cancel::Unrecorded => failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "UNAVAILABLE",
            "The cancel could not be recorded, so the call still waits.",
        ),
        Cancel::Undropped => failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "UNAVAILABLE",
            "The answer could not be dropped, so the same call still reads it.",
        ),
        Cancel::Unread => unread(),
    }
}

/// The word a cancel is logged with.
fn cancel_word(cancel: Cancel) -> &'static str {
    match cancel {
        Cancel::Now => "now",
        Cancel::Already => "already",
        Cancel::Dropped => "dropped",
        Cancel::NotFound => "not_found",
        Cancel::Conflict => "conflict",
        Cancel::Unrecorded => "unrecorded",
        Cancel::Undropped => "undropped",
        Cancel::Unread => "unread",
    }
}

/// `DELETE /internal/approvals/{id}?workspaceId=&sessionId=`. Cancels one
/// waiting kept call of that session: nothing is sent. Or drops the answer
/// of one that is read again, so the same call sent after that is a new
/// call. The answer says which, or that it was done before.
async fn cancel_approval(
    _caller: InternalCaller,
    State(state): State<GatewayState>,
    Path(approval_id): Path<String>,
    query: Result<Query<SessionQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return invalid_query("Send workspaceId and sessionId.");
    };
    if !usable_id(&query.workspace_id) || !usable_id(&query.session_id) || !usable_id(&approval_id)
    {
        return invalid_query("An id is not usable.");
    }
    let span = info_span!(
        "approval_cancel",
        workspace_id = %query.workspace_id,
        session_id = %query.session_id,
        auth_method = "internal",
        approval_id = %approval_id,
    );
    async move {
        let scope = match scope(&state, query.workspace_id, query.session_id).await {
            Ok(scope) => scope,
            Err(unserved) => return unserved.into_response(),
        };
        let cancel = proxy::kept::cancel(
            &*state.approval_store,
            &state.policy_engine.pool,
            &scope.organization_id,
            &scope.workspace_id,
            &scope.session_id,
            &approval_id,
        )
        .await;
        info!(cancelled = cancel_word(cancel), "approval cancel answered");
        cancel_answer(cancel)
    }
    .instrument(span)
    .await
}

#[cfg(test)]
#[path = "session_approvals_tests.rs"]
mod tests;
