//! Kept calls, on the server's side: what a person's decision on one
//! starts, and the sweep that ends the ones nobody answered.
//!
//! A kept call has no connection to answer on (`proxy::kept`). So the
//! gateway instance a decision reaches takes the call (its claim), and for
//! an approval sends it through the lane it came in by and records what
//! came of it. Every step is a step in the store all instances share, so
//! any of them can take any call and no two take the same one.

use std::time::Duration;

use anyhow::Context as _;
use approval::hold::Rejection;
use approval::kept::{Claimed, CLAIM_SECS};
use approval::{unix_now, PendingApproval};
use hyper::Response;
use proxy::connect::{self, ConnectError, PolicyEngineExt as _, SessionNow, Stopped};
use proxy::kept::{self, Answer, Approved, Call, Door, Slot};
use tokio::time::{timeout_at, Instant};
use tracing::{info_span, warn, Instrument};

use crate::{GatewayState, ProxyContext};

/// The longest the send of one call may take, measured from when the call
/// was taken: inside its claim, with time left to record what came of it.
/// It covers the looks before the send too (the call's opening, its
/// session's row). A call not ready to send by then waits again, unsent. A
/// send still running then is recorded as sent with no answer, before the
/// claim runs out and another instance reads it that way.
const SEND_MAX: Duration = Duration::from_secs(CLAIM_SECS - 30);

/// How often the sweep looks for calls that ran out of time.
const SWEEP_EVERY: Duration = Duration::from_secs(5);

/// The most calls one look of the sweep takes.
const SWEEP_BATCH: usize = 100;

/// Who is on the other end of a kept call's send, for the logs: nobody.
const NO_PEER: &str = "kept-call";

/// What became of a person's decision on a kept call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Decided {
    /// It is taken: the call is on its way out, or it is denied.
    Taken,
    /// Somebody else has the call: it is being sent, or it is ending.
    TooLate,
    /// It could not be taken now, and the call still waits.
    Unavailable,
}

/// What a person chose for one kept call. (Approving its whole command is
/// no choice for one call: `proxy::command::approve`.)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Choice {
    Approve,
    Deny,
}

/// Decide the kept call `approval_id` of this vault in the name of
/// `user_id`. A denial ends it. An approval marks it as being sent and
/// sends it from here, and is answered as soon as it is marked: what the
/// send comes to is the call's outcome, which its agent reads.
pub(crate) async fn decide(
    state: &GatewayState,
    organization_id: &str,
    workspace_id: &str,
    approval_id: &str,
    choice: Choice,
    user_id: String,
) -> Decided {
    let store = &*state.approval_store;
    // Read before the claim, so the send's deadline falls inside the claim
    // however long the store took to give it.
    let taken = Instant::now();
    let Some(claimed) =
        kept::claim_waiting(store, organization_id, workspace_id, approval_id).await
    else {
        return Decided::TooLate;
    };
    match choice {
        Choice::Deny => {
            if kept::refuse(store, &claimed, Rejection::Declined, Some(user_id)).await {
                Decided::Taken
            } else {
                Decided::TooLate
            }
        }
        Choice::Approve => {
            let sending = match kept::mark_sending(store, claimed.clone(), Some(user_id)).await {
                Ok(sending) => sending,
                Err(error) => {
                    warn!(approval_id = %approval_id, error = ?error, "a kept call could not be marked as sending");
                    // Given back as it was. Should that fail too, its claim
                    // runs out by itself and it waits again.
                    let _ = store.release(&claimed).await;
                    return Decided::Unavailable;
                }
            };
            let state = state.clone();
            let span = info_span!("kept_send", approval_id = %approval_id);
            // A shutdown's drain waits for a send that has begun.
            let drain_guard = shutdown::task_guard();
            tokio::spawn(
                async move {
                    let _drain_guard = drain_guard;
                    send(&state, &sending, taken + SEND_MAX).await;
                }
                .instrument(span),
            );
            Decided::Taken
        }
    }
}

/// Send the call in `claimed`, which is marked as sending, and record what
/// came of it. Every step ends by `deadline`: a send that began after its
/// claim ran out would go out beside the call its agent sent again, having
/// read this one as never run.
async fn send(state: &GatewayState, claimed: &Claimed, deadline: Instant) {
    let store = &*state.approval_store;
    let crypto = &*state.policy_engine.crypto;
    let card = &claimed.card;
    let Ok(opened) = timeout_at(deadline, opened(state, card)).await else {
        return not_ready(state, claimed).await;
    };
    let Some((call, approved)) = opened else {
        return kept::wait_again(store, claimed).await;
    };
    let session = connect::session_now(
        &state.policy_engine.pool,
        &card.organization_id,
        &card.session_id,
    );
    let Ok(session) = timeout_at(deadline, session).await else {
        return not_ready(state, claimed).await;
    };
    let session = match session {
        Ok(SessionNow::Live(session)) => session,
        Ok(SessionNow::Over) => {
            return kept::end_stopped(store, crypto, claimed, &call, &approved, Stopped::Over)
                .await;
        }
        Ok(SessionNow::Paused) => {
            return kept::end_stopped(store, crypto, claimed, &call, &approved, Stopped::Paused)
                .await;
        }
        Err(error) => {
            warn!(error = %format_args!("{error:#}"), "the session of an approved call could not be read; it waits again");
            return kept::wait_again(store, claimed).await;
        }
    };
    // A look that ended the first time it was asked passed its deadline
    // unchecked: a timeout asks the work before it reads the clock. So the
    // clock is read here: nothing is sent once the time is up.
    if Instant::now() >= deadline {
        return not_ready(state, claimed).await;
    }
    let sent = approved.in_its_row(answer_of(state, &call, &session, &approved));
    let answer = timeout_at(deadline, sent).await.unwrap_or_else(|_| {
        Err(anyhow::anyhow!(
            "the send was not over {SEND_MAX:?} after the call was taken"
        ))
    });
    kept::end_send(store, crypto, claimed, &approved, answer).await;
}

/// Give back a call whose looks before the send ran into its deadline.
/// Nothing was sent. Its claim still has the time to give it back in, and a
/// call whose claim ran out all the same is not given back: the store
/// writes nothing for a claim that is no longer its holder's.
async fn not_ready(state: &GatewayState, claimed: &Claimed) {
    warn!("an approved call was not ready to send in time; it waits again");
    kept::wait_again(&*state.approval_store, claimed).await;
}

/// The call of `card`, opened, with the approval it goes out with. `None`
/// when it cannot be read.
async fn opened(state: &GatewayState, card: &PendingApproval) -> Option<(Call, Approved)> {
    let slot = Slot::of(card);
    let Some(sealed) = state
        .approval_store
        .kept_call(slot.organization_id, slot.workspace_id, slot.approval_id)
        .await
    else {
        warn!("an approved call is not in the store; it waits again");
        return None;
    };
    let call = match slot.open_call(&state.policy_engine.crypto, &sealed).await {
        Ok(call) => call,
        Err(error) => {
            warn!(%error, "an approved call could not be opened; it waits again");
            return None;
        }
    };
    let approved = Approved::of(card, &call)?;
    Some((call, approved))
}

/// Send `call` for `session` through the lane it came in by, and read its
/// answer whole.
async fn answer_of(
    state: &GatewayState,
    call: &Call,
    session: &db::SessionRow,
    approved: &Approved,
) -> anyhow::Result<Answer> {
    match &call.door {
        Door::Tunnel => {
            let client =
                crate::upstream_client(state, "https", common::util::strip_port(&call.authority));
            let resp = proxy::mitm::send_kept(
                call,
                session,
                approved,
                client,
                &*state.cache,
                &state.approval_store,
                &state.policy_engine,
            )
            .await?;
            Answer::capture(call, resp)
                .await
                .map_err(|error| anyhow::anyhow!("reading the answer: {error}"))
        }
        Door::Proxy | Door::Address { .. } => {
            let resp = send_proxied(state, call, session, approved).await?;
            Answer::capture(call, resp)
                .await
                .context("reading the answer")
        }
    }
}

/// Send a kept call that came in as a proxy request or by the address form:
/// resolved again from its session's row, never a token, and served as that
/// lane serves a request (`serve_resolved`).
async fn send_proxied(
    state: &GatewayState,
    call: &Call,
    session: &db::SessionRow,
    approved: &Approved,
) -> anyhow::Result<Response<axum::body::Body>> {
    let req = call.request()?;
    let scheme: &'static str = if call.scheme == "http" {
        "http"
    } else {
        "https"
    };
    let authority: hyper::http::uri::Authority = call
        .authority
        .parse()
        .context("a kept call's upstream is not an authority")?;
    let default_port = if scheme == "https" { 443 } else { 80 };
    let target = common::proxy_target::parse(&authority, default_port)
        .map_err(|refusal| anyhow::anyhow!("a kept call's upstream was refused: {refusal:?}"))?;

    let service_id = connect::extract_service_id(req.headers());
    let pins = connect::ServicePins {
        header: service_id.as_deref(),
        proxy_user: call.proxy_user_pin.as_deref(),
    };
    let named: Vec<&str> = pins.named().into_iter().collect();
    let resolved = match state
        .policy_engine
        .resolve_naming(session, &target.host, &named)
        .await
    {
        Ok(resolved) => resolved,
        // It stopped between the look at its row and now.
        Err(ConnectError::StoppedSession | ConnectError::InvalidToken) => {
            return Ok(stopped(Stopped::Over));
        }
        Err(ConnectError::PausedSession) => return Ok(stopped(Stopped::Paused)),
        Err(ConnectError::Internal(error)) => return Err(error),
    };
    let ctx = ProxyContext::without_token(
        &session.organization_id,
        &session.workspace_id,
        &session.id,
        &session.name,
        session.unclaimed_until_ms,
    );
    crate::serve_resolved(
        req,
        target,
        scheme,
        ctx,
        resolved,
        pins,
        // A call a person approved by itself goes out as that call, and
        // under no command's approval.
        None,
        &NO_PEER,
        state,
        &call.door,
        Some(approved),
    )
    .await
}

/// What a call whose session stopped is answered, as this lane answers.
fn stopped(why: Stopped) -> Response<axum::body::Body> {
    let resp: Response<proxy::hooks::ForwardResponseBody> = proxy::response::session_stopped(why);
    resp.map(axum::body::Body::new)
}

// ── The sweep ──────────────────────────────────────────────────────────

/// Ends the kept calls nobody answered in time, and the ones an instance
/// that is gone left mid-send, until the gateway shuts down. Every instance
/// runs one: the store hands each call to one of them.
pub(crate) async fn sweep(state: GatewayState) {
    let mut shutdown = shutdown::subscribe();
    let mut tick = tokio::time::interval(SWEEP_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = tick.tick() => {}
            () = shutdown.wait() => return,
        }
        sweep_once(&state, unix_now()).await;
    }
}

/// One look of the sweep: end every call the store names as due at `now`.
async fn sweep_once(state: &GatewayState, now: u64) {
    let store = &*state.approval_store;
    for due in store.due(now, SWEEP_BATCH).await {
        kept::end_if_due(store, &due.organization_id, &due.workspace_id, &due.id, now).await;
    }
}

#[cfg(test)]
#[path = "kept_send_tests.rs"]
mod tests;
