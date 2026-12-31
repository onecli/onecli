//! A person's decision on a kept call, and the sweep. What a decision does
//! to the call in the store needs no database. One approved call is sent
//! whole, through the proxy lane to a real upstream, over a real database:
//! its session is read from its row.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use approval::kept::{Kept, KeptState, Outcome, KEEP_SECS};
use hyper::body::Incoming;
use hyper::{Method, Request, StatusCode};
use proxy::kept::{Decided as Services, Origin, Standing};
use proxy::test_support as fixtures;

use super::*;
use crate::internal_sources::tests::state;

const ORG: &str = "org";
const VAULT: &str = "ws";
const SESSION: &str = "s1";

/// A call to `authority` that came in as a plain proxy request and carries
/// no service.
fn call(authority: &str) -> Call {
    Call::of(
        Origin {
            door: &Door::Proxy,
            authority,
            proxy_user_pin: None,
            exec_run: None,
        },
        "http",
        &Method::POST,
        "/v1/things?x=1",
        &hyper::HeaderMap::new(),
        br#"{"name":"a"}"#.to_vec(),
        Services::with(false, None, &[]),
    )
}

/// Keep `call` as `id` for the session, as the forward pipeline does, with
/// `left` seconds to be approved in.
async fn keep(
    state: &GatewayState,
    (organization_id, workspace_id, session_id): (&str, &str, &str),
    id: &str,
    call: &Call,
    left: u64,
) -> PendingApproval {
    let now = unix_now();
    let card = PendingApproval {
        id: id.to_string(),
        organization_id: organization_id.to_string(),
        workspace_id: workspace_id.to_string(),
        session_id: session_id.to_string(),
        session_name: "Session".to_string(),
        method: call.method.clone(),
        scheme: call.scheme.clone(),
        host: call.authority.clone(),
        path: call.path.clone(),
        headers: Default::default(),
        body_preview: None,
        summary: None,
        raw_body: None,
        app: None,
        batch: None,
        rule_id: None,
        always_allow_tool: None,
        kept: Some(Kept {
            fingerprint: call.fingerprint(session_id),
            state: KeptState::Waiting,
            log_id: format!("log-{id}"),
            triggered_at: "2026-01-01T00:00:00Z".to_string(),
            unreachable: false,
            command_only: false,
        }),
        command: None,
        created_at: now,
        expires_at: now + left,
    };
    let answer: Response<proxy::hooks::ForwardResponseBody> = kept::keep(
        &*state.approval_store,
        &state.policy_engine.crypto,
        &card,
        call,
        || {},
    )
    .await
    .expect("its organization has room");
    assert_eq!(answer.status(), StatusCode::FORBIDDEN, "kept, and pending");
    card
}

/// A state with no database behind it: enough for what a decision does to
/// a call in the store.
async fn storeless() -> GatewayState {
    state(context::PolicyEngine::test_stub()).await
}

async fn decide_as(state: &GatewayState, id: &str, choice: Choice) -> Decided {
    decide(state, ORG, VAULT, id, choice, "user-1".to_string()).await
}

async fn standing(state: &GatewayState, id: &str) -> Option<Standing> {
    kept::standing(&*state.approval_store, ORG, VAULT, id)
        .await
        .expect("the store answers")
}

/// How the call `id` ended. Panics while it has not.
async fn outcome(state: &GatewayState, id: &str) -> Outcome {
    match standing(state, id).await {
        Some(Standing::Settled(settled)) => settled.outcome,
        other => panic!("the call has not ended: {other:?}"),
    }
}

/// The kept state of the call `id`. Panics once it ended.
async fn waiting(state: &GatewayState, id: &str) -> Kept {
    match standing(state, id).await {
        Some(Standing::Open(card)) => card.kept.expect("a kept call's card"),
        other => panic!("the call no longer waits: {other:?}"),
    }
}

// ── A decision ─────────────────────────────────────────────────────────

#[tokio::test]
async fn a_denial_ends_the_call_and_a_later_decision_is_too_late() {
    let state = storeless().await;
    keep(
        &state,
        (ORG, VAULT, SESSION),
        "a1",
        &call("api.example.com"),
        KEEP_SECS,
    )
    .await;

    assert_eq!(decide_as(&state, "a1", Choice::Deny).await, Decided::Taken);
    assert_eq!(outcome(&state, "a1").await, Outcome::Denied);
    for late in [Choice::Approve, Choice::Deny] {
        assert_eq!(decide_as(&state, "a1", late).await, Decided::TooLate);
    }
    assert_eq!(outcome(&state, "a1").await, Outcome::Denied);
}

#[tokio::test]
async fn a_call_somebody_else_has_is_not_decided_twice() {
    let state = storeless().await;
    keep(
        &state,
        (ORG, VAULT, SESSION),
        "a1",
        &call("api.example.com"),
        KEEP_SECS,
    )
    .await;
    // Another instance took it a moment ago: an approval it is sending, or
    // the agent's own cancel.
    state
        .approval_store
        .claim(ORG, VAULT, "a1")
        .await
        .expect("claimed");

    for late in [Choice::Approve, Choice::Deny] {
        assert_eq!(decide_as(&state, "a1", late).await, Decided::TooLate);
    }
    assert_eq!(waiting(&state, "a1").await.state, KeptState::Waiting);
}

#[tokio::test]
async fn a_decision_reaches_only_a_call_of_its_own_vault() {
    let state = storeless().await;
    keep(
        &state,
        (ORG, VAULT, SESSION),
        "a1",
        &call("api.example.com"),
        KEEP_SECS,
    )
    .await;

    for (organization_id, workspace_id) in [(ORG, "other-ws"), ("other-org", VAULT)] {
        let decided = decide(
            &state,
            organization_id,
            workspace_id,
            "a1",
            Choice::Deny,
            "user-1".to_string(),
        )
        .await;
        assert_eq!(decided, Decided::TooLate);
    }
    assert_eq!(waiting(&state, "a1").await.state, KeptState::Waiting);
}

// ── The sweep ──────────────────────────────────────────────────────────

#[tokio::test]
async fn the_sweep_ends_only_the_calls_whose_time_ran_out() {
    let state = storeless().await;
    let (soon, later) = (call("soon.example.com"), call("later.example.com"));
    keep(&state, (ORG, VAULT, SESSION), "soon", &soon, 60).await;
    keep(&state, (ORG, VAULT, SESSION), "later", &later, KEEP_SECS).await;

    sweep_once(&state, unix_now()).await;
    assert_eq!(waiting(&state, "soon").await.state, KeptState::Waiting);

    sweep_once(&state, unix_now() + 61).await;
    assert_eq!(outcome(&state, "soon").await, Outcome::Expired);
    assert_eq!(waiting(&state, "later").await.state, KeptState::Waiting);
    // What was not ended is free to be decided.
    assert_eq!(
        decide_as(&state, "later", Choice::Deny).await,
        Decided::Taken
    );
}

#[tokio::test]
async fn the_sweep_gives_back_a_call_that_still_has_time() {
    let state = storeless().await;
    keep(
        &state,
        (ORG, VAULT, SESSION),
        "a1",
        &call("api.example.com"),
        KEEP_SECS,
    )
    .await;

    // Named as due, and waiting with time left by the time it is looked at.
    kept::end_if_due(&*state.approval_store, ORG, VAULT, "a1", unix_now()).await;

    assert_eq!(waiting(&state, "a1").await.state, KeptState::Waiting);
    assert_eq!(decide_as(&state, "a1", Choice::Deny).await, Decided::Taken);
}

#[tokio::test]
async fn the_sweep_reads_a_call_left_mid_send_as_sent_and_never_sends_it() {
    let state = storeless().await;
    let store = &*state.approval_store;
    keep(
        &state,
        (ORG, VAULT, SESSION),
        "a1",
        &call("api.example.com"),
        KEEP_SECS,
    )
    .await;
    let claimed = kept::claim_waiting(store, ORG, VAULT, "a1")
        .await
        .expect("claimed");
    let sending = kept::mark_sending(store, claimed, Some("user-1".to_string()))
        .await
        .expect("marked");
    // The instance that was sending it is gone: its claim ran out.
    store.release(&sending).await.expect("released");

    sweep_once(&state, unix_now()).await;

    assert_eq!(outcome(&state, "a1").await, Outcome::Unknown);
}

// ── A send, whole ──────────────────────────────────────────────────────

/// What the upstream was sent: each request's method, path and body.
type Received = Arc<Mutex<Vec<(String, String, Vec<u8>)>>>;

/// An upstream that answers every request `201 {"id":7}` and keeps what it
/// was sent.
async fn upstream() -> (std::net::SocketAddr, Received) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind upstream");
    let addr = listener.local_addr().expect("local addr");
    let received = Received::default();
    let log = Arc::clone(&received);
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                    let log = Arc::clone(&log);
                    async move {
                        let (parts, body) = req.into_parts();
                        let body =
                            axum::body::to_bytes(axum::body::Body::new(body), usize::MAX).await?;
                        log.lock().expect("upstream log").push((
                            parts.method.to_string(),
                            parts.uri.to_string(),
                            body.to_vec(),
                        ));
                        let mut resp = Response::new(axum::body::Body::from(r#"{"id":7}"#));
                        *resp.status_mut() = StatusCode::CREATED;
                        Ok::<_, axum::Error>(resp)
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(hyper_util::rt::TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    (addr, received)
}

/// A state over the test database, reset under `prefix`, with one live
/// session on one vault, whose upstream client reaches `api.kept.test` at
/// `upstream`. `None` when no test database is set.
struct World {
    state: GatewayState,
    pool: sqlx::PgPool,
    org: String,
    vault: String,
    session: String,
}

impl World {
    async fn over(prefix: &str, upstream: std::net::SocketAddr) -> Option<Self> {
        let pool = fixtures::test_pool().await?;
        let like = format!("{prefix}%");
        fixtures::reset_sessions(&pool, prefix).await;
        for sql in [
            "DELETE FROM access_profile_vaults WHERE vault_id LIKE $1",
            "DELETE FROM access_profiles WHERE id LIKE $1",
            "DELETE FROM vaults WHERE id LIKE $1",
            "DELETE FROM organizations WHERE id LIKE $1",
        ] {
            sqlx::query(sql)
                .bind(&like)
                .execute(&pool)
                .await
                .expect("reset");
        }
        let world = Self {
            state: GatewayState {
                http_client: reqwest::Client::builder()
                    .resolve("api.kept.test", upstream)
                    .build()
                    .expect("client"),
                ..state(context::PolicyEngine::test_with_pool(
                    pool.clone(),
                    Duration::from_secs(1),
                ))
                .await
            },
            pool,
            org: format!("{prefix}org"),
            vault: format!("{prefix}v1"),
            session: format!("{prefix}s1"),
        };
        fixtures::org(&world.pool, &world.org).await;
        fixtures::workspace(&world.pool, &world.vault, &world.org).await;
        fixtures::vault_profile(&world.pool, &world.vault, &world.org).await;
        fixtures::session_row(&world.pool, &world.session, &world.vault, &world.org).await;
        Some(world)
    }

    async fn keep(&self, id: &str, call: &Call) {
        keep(
            &self.state,
            (&self.org, &self.vault, &self.session),
            id,
            call,
            KEEP_SECS,
        )
        .await;
    }

    async fn approve(&self, id: &str) -> Decided {
        decide(
            &self.state,
            &self.org,
            &self.vault,
            id,
            Choice::Approve,
            "user-1".to_string(),
        )
        .await
    }

    /// The call `id` once its send ended, with its answer when it has one.
    async fn ended(&self, id: &str) -> (Outcome, Option<Answer>) {
        let store = &*self.state.approval_store;
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(settled) = store
                .settled(&self.org, &self.vault, id)
                .await
                .expect("the store answers")
            {
                let answer = kept::answer_of(store, &self.state.policy_engine.crypto, &settled)
                    .await
                    .expect("the store answers");
                return (settled.outcome, answer);
            }
            assert!(Instant::now() < deadline, "the send never ended");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

#[tokio::test]
async fn kept_send_pg_an_approved_call_goes_out_once_and_settles_with_its_answer() {
    let (addr, received) = upstream().await;
    let Some(world) = World::over("keptsend1", addr).await else {
        return;
    };
    let call = call(&format!("api.kept.test:{}", addr.port()));
    world.keep("a1", &call).await;

    // The decision is answered as soon as the call is marked.
    assert_eq!(world.approve("a1").await, Decided::Taken);
    // A second one finds it taken, and sends nothing.
    assert_eq!(world.approve("a1").await, Decided::TooLate);

    let (outcome, answer) = world.ended("a1").await;
    assert_eq!(outcome, Outcome::Answered);
    let answer = answer.expect("its answer");
    assert_eq!(answer.status, 201);
    assert_eq!(answer.body, br#"{"id":7}"#);
    assert_eq!(
        *received.lock().expect("upstream log"),
        vec![(
            "POST".to_string(),
            "/v1/things?x=1".to_string(),
            br#"{"name":"a"}"#.to_vec()
        )],
        "sent once, as it was kept"
    );
}

#[tokio::test]
async fn kept_send_pg_a_call_whose_session_ended_is_answered_session_over_and_not_sent() {
    let (addr, received) = upstream().await;
    let Some(world) = World::over("keptsend2", addr).await else {
        return;
    };
    let call = call(&format!("api.kept.test:{}", addr.port()));
    world.keep("a1", &call).await;
    sqlx::query("UPDATE agent_sessions SET ended_at = (now() AT TIME ZONE 'utc') WHERE id = $1")
        .bind(&world.session)
        .execute(&world.pool)
        .await
        .expect("ended");

    assert_eq!(world.approve("a1").await, Decided::Taken);

    let (outcome, answer) = world.ended("a1").await;
    assert_eq!(outcome, Outcome::Answered);
    let answer = answer.expect("the refusal");
    assert_eq!(answer.status, 401);
    let body: serde_json::Value = serde_json::from_slice(&answer.body).expect("json");
    assert_eq!(body["error"], proxy::response::ERROR_SESSION_OVER);
    assert!(
        received.lock().expect("upstream log").is_empty(),
        "it was sent"
    );
}

#[tokio::test]
async fn kept_send_pg_a_call_that_cannot_reach_its_service_waits_again() {
    // Nothing listens there: the dial is refused.
    let closed = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        listener.local_addr().expect("local addr")
    };
    let Some(world) = World::over("keptsend3", closed).await else {
        return;
    };
    let call = call(&format!("api.kept.test:{}", closed.port()));
    world.keep("a1", &call).await;

    assert_eq!(world.approve("a1").await, Decided::Taken);

    let store = &*world.state.approval_store;
    let deadline = Instant::now() + Duration::from_secs(10);
    let kept = loop {
        let card = store
            .get_kept(&world.org, &world.vault, "a1")
            .await
            .expect("the store answers")
            .expect("it still waits");
        let kept = card.kept.expect("a kept call's card");
        if kept.state == KeptState::Waiting {
            break kept;
        }
        assert!(Instant::now() < deadline, "the send never ended");
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert!(kept.unreachable, "its card says the approval sent nothing");
    assert!(store
        .settled(&world.org, &world.vault, "a1")
        .await
        .expect("the store answers")
        .is_none());
    // Approving again is taken again.
    assert_eq!(world.approve("a1").await, Decided::Taken);
}

#[tokio::test]
async fn kept_send_pg_a_call_refused_on_its_way_out_leaves_one_row_its_own() {
    // The process-wide request log. It can be installed once per process,
    // so exactly one test in this binary reads it. Wide, because
    // `on_request` drops events when it is full.
    let (tx, mut request_log) = tokio::sync::mpsc::channel(1 << 16);
    assert!(
        telemetry::core::SENDER.set(tx).is_ok(),
        "one reader of the request log per test binary"
    );
    let (addr, received) = upstream().await;
    let Some(world) = World::over("keptsend5", addr).await else {
        return;
    };
    // An address the destination guard refuses, and no rule: the guard
    // records each refusal itself, as it does for any request.
    world.keep("a1", &call("169.254.169.254")).await;

    assert_eq!(world.approve("a1").await, Decided::Taken);

    let (outcome, answer) = world.ended("a1").await;
    assert_eq!(outcome, Outcome::Answered);
    assert_eq!(answer.expect("the refusal").status, 403);
    assert!(
        received.lock().expect("upstream log").is_empty(),
        "it was sent"
    );
    // Every row of the session up to the close of the call's own, which
    // whoever sends it writes last.
    let mut rows = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !rows.contains(&Some("log-a1".to_string())) {
        let event = tokio::time::timeout_at(deadline, request_log.recv())
            .await
            .expect("its row was never closed")
            .expect("the request log is open");
        if event.session_id == world.session {
            rows.push(event.existing_log_id);
        }
    }
    assert_eq!(
        rows,
        vec![Some("log-a1".to_string())],
        "the refusal wrote a row of its own"
    );
}

#[tokio::test]
async fn kept_send_pg_a_call_whose_claim_has_no_time_left_is_not_sent_and_waits_again() {
    let (addr, received) = upstream().await;
    let Some(world) = World::over("keptsend4", addr).await else {
        return;
    };
    let call = call(&format!("api.kept.test:{}", addr.port()));
    world.keep("a1", &call).await;
    let store = &*world.state.approval_store;
    // Taken as a decision takes it.
    let claimed = kept::claim_waiting(store, &world.org, &world.vault, "a1")
        .await
        .expect("claimed");
    let sending = kept::mark_sending(store, claimed, Some("user-1".to_string()))
        .await
        .expect("marked");

    // The looks before the send took all the time its claim had.
    send(&world.state, &sending, tokio::time::Instant::now()).await;

    assert!(
        received.lock().expect("upstream log").is_empty(),
        "it was sent"
    );
    let card = store
        .get_kept(&world.org, &world.vault, "a1")
        .await
        .expect("the store answers")
        .expect("it still waits");
    let kept = card.kept.expect("a kept call's card");
    assert_eq!(kept.state, KeptState::Waiting);
    assert!(kept.unreachable, "its card says the approval sent nothing");
    assert!(store
        .settled(&world.org, &world.vault, "a1")
        .await
        .expect("the store answers")
        .is_none());
    // Approving again is taken again.
    assert_eq!(world.approve("a1").await, Decided::Taken);
}

// ── Who is told of a decision ──────────────────────────────────────────

/// Keeps each decision it is told, as (user, vault, app, host, approved,
/// seconds waited).
struct Told;

type Heard = (String, String, Option<String>, String, bool, u64);

static HEARD: Mutex<Vec<Heard>> = Mutex::new(Vec::new());

impl telemetry::observer::Observer for Told {
    fn decision(&self, d: telemetry::observer::Decision<'_>) {
        HEARD.lock().expect("heard").push((
            d.user_id.to_string(),
            d.workspace_id.to_string(),
            d.app.map(str::to_string),
            d.host.to_string(),
            d.approved,
            d.waited.as_secs(),
        ));
    }
}

/// The observer is told of each decision that was taken, once, and of none
/// that was not: a second answer, an unknown id, another vault's id, and
/// the two choices a card does not offer.
#[tokio::test]
async fn kept_send_pg_only_a_decision_that_was_taken_is_told() {
    use approval::ApprovalDecision::{Approve, ApproveCommand, Deny};

    let (addr, _received) = upstream().await;
    let Some(world) = World::over("keptsend6", addr).await else {
        return;
    };
    // Installed once per process: exactly one test in this binary does.
    telemetry::observer::install(Box::new(Told));
    let store = &*world.state.approval_store;
    let host = format!("api.kept.test:{}", addr.port());
    // The same call twice would be one card.
    let mut another = call(&host);
    another.path = "/v1/other".to_string();
    world.keep("a1", &call(&host)).await;
    world.keep("a2", &another).await;

    // Three held calls: each waits on its connection.
    let mut held = Vec::new();
    for (id, command) in [("h1", false), ("h2", true), ("h3", false)] {
        let mut card = store
            .get_pending(&world.org, &world.vault, "a1")
            .await
            .expect("the kept card");
        card.id = id.to_string();
        card.kept = None;
        card.app = Some("github".to_string());
        card.created_at = unix_now() - 30;
        card.command = command.then(|| approval::command::Command {
            text: "make release".to_string(),
            exact: "digest".to_string(),
            run: "run-1".to_string(),
            service: "service-1".to_string(),
            reads: false,
        });
        held.push(store.prepare_wait(&world.org, &world.vault, id).await);
        store.store(&card).await.expect("stored");
    }

    let decide = |vault: String, id: &'static str, decision| {
        let state = &world.state;
        async move {
            let (status, _) =
                crate::deliver_decision(state, &vault, "user-1".to_string(), id, decision).await;
            status
        }
    };
    let vault = || world.vault.clone();
    let heard = || std::mem::take(&mut *HEARD.lock().expect("heard"));
    let told = |app: Option<&str>, approved| {
        let app = app.map(str::to_string);
        (
            "user-1".to_string(),
            world.vault.clone(),
            app,
            host.clone(),
            approved,
        )
    };
    let without_wait =
        |(user, vault, app, host, approved, _): Heard| (user, vault, app, host, approved);

    for (id, decision, app, approved) in [
        ("a1", Approve, None, true),
        ("a2", Deny, None, false),
        ("h1", Approve, Some("github"), true),
        ("h2", ApproveCommand, Some("github"), true),
    ] {
        assert_eq!(decide(vault(), id, decision).await, StatusCode::OK, "{id}");
        let mut now = heard();
        assert_eq!(now.len(), 1, "{id} is told once");
        let one = now.remove(0);
        if app.is_some() {
            assert!((30..40).contains(&one.5), "{id} waited {}", one.5);
        }
        assert_eq!(without_wait(one), told(app, approved), "{id}");
    }

    for (vault, id, decision) in [
        (vault(), "a2", Deny),
        (vault(), "unknown", Approve),
        ("another-vault".to_string(), "h3", Approve),
        // It belongs to no command.
        (vault(), "h3", ApproveCommand),
    ] {
        assert_ne!(decide(vault, id, decision).await, StatusCode::OK, "{id}");
        assert_eq!(heard(), Vec::new(), "{id} was not taken");
    }
}
