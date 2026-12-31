//! The session's approvals door. Its reads are driven over the in-memory
//! store, which needs no database. The session check, and the routes whole
//! (real HTTP requests through the door's own router, the shared secret
//! checked by its real extractor), are driven over a real database.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Method, Request};
use tower::ServiceExt;

use approval::kept::{Claimed, Keep, Kept, KeptState, KEEP_SECS, SETTLED_SECS};
use approval::unix_now;
use proxy::kept::{AddressForm, Call, Decided, Door, Header, Origin, Slot};
use proxy::test_support as fixtures;

use super::*;
use crate::internal_sources::tests::{install_secret, state, SECRET};

fn crypto() -> CryptoService {
    CryptoService::from_base64_key("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=").expect("key")
}

fn scope_of(organization_id: &str, workspace_id: &str, session_id: &str) -> Scope {
    Scope {
        organization_id: organization_id.to_string(),
        workspace_id: workspace_id.to_string(),
        session_id: session_id.to_string(),
    }
}

/// The scope most scenes read as.
fn ours() -> Scope {
    scope_of("org", "ws", "s1")
}

/// A call of its own per `id`, so no two are the same call.
fn call(id: &str) -> Call {
    Call::of(
        Origin {
            door: &Door::Tunnel,
            authority: "api.example.com",
            proxy_user_pin: None,
            exec_run: None,
        },
        "https",
        &Method::POST,
        &format!("/v1/things/{id}"),
        &HeaderMap::new(),
        b"{}".to_vec(),
        Decided::with(
            true,
            Some(&common::service_ref::ServiceRef::app_connection("conn-1")),
            &[],
        ),
    )
}

/// The card of `id` in `scope`: a kept call's when `kept`, a held call's
/// otherwise.
fn card(id: &str, scope: &Scope, kept: bool) -> PendingApproval {
    let call = call(id);
    let now = unix_now();
    PendingApproval {
        id: id.to_string(),
        organization_id: scope.organization_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        session_id: scope.session_id.clone(),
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
        kept: kept.then(|| Kept {
            fingerprint: call.fingerprint(&scope.session_id),
            state: KeptState::Waiting,
            log_id: format!("log-{id}"),
            triggered_at: "2026-01-01T00:00:00Z".to_string(),
            unreachable: false,
            command_only: false,
        }),
        command: None,
        created_at: now,
        expires_at: now + KEEP_SECS,
    }
}

/// Keep the call `id` of `scope`, as the forward pipeline does.
async fn keep(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    id: &str,
    scope: &Scope,
) -> PendingApproval {
    keep_card(store, crypto, card(id, scope, true)).await
}

/// Keep the call `id` of `scope` as one that only reads.
async fn keep_read(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    id: &str,
    scope: &Scope,
) -> PendingApproval {
    let read = PendingApproval {
        method: Method::GET.to_string(),
        ..card(id, scope, true)
    };
    keep_card(store, crypto, read).await
}

async fn keep_card(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    card: PendingApproval,
) -> PendingApproval {
    let sealed = Slot::of(&card)
        .seal_call(crypto, &call(&card.id))
        .await
        .expect("sealed");
    assert_eq!(
        store.keep(&card, &sealed).await.expect("kept"),
        Keep::Stored
    );
    card
}

/// Mark a waiting kept call as being sent, as an approval does.
async fn send(store: &dyn ApprovalStore, card: PendingApproval) -> Claimed {
    let mut claimed = store
        .claim(&card.organization_id, &card.workspace_id, &card.id)
        .await
        .expect("claimed");
    if let Some(kept) = claimed.card.kept.as_mut() {
        kept.state = KeptState::Sending { approved_by: None };
    }
    store.put_claimed(&claimed).await.expect("written");
    claimed
}

fn header(name: &str, value: &[u8]) -> Header {
    Header {
        name: name.to_string(),
        value: value.to_vec(),
    }
}

fn answer(headers: Vec<Header>, body: &[u8]) -> Answer {
    Answer {
        status: 201,
        headers,
        body: body.to_vec(),
        body_kept: true,
        address: None,
        own: false,
        decided: None,
    }
}

/// Approve, send and answer a waiting kept call.
async fn answered(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    card: PendingApproval,
    answer: &Answer,
) {
    let card = send(store, card).await;
    assert!(proxy::kept::settle_answered(store, crypto, &card, answer).await);
}

/// Settle a waiting kept call with no answer.
async fn ended(store: &dyn ApprovalStore, card: PendingApproval, outcome: Outcome) {
    let card = send(store, card).await;
    assert!(proxy::kept::settle(store, &card, outcome, None).await);
}

async fn read(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    scope: &Scope,
    id: &str,
) -> Option<OutcomeBody> {
    outcome_of(store, crypto, scope, id, Duration::ZERO)
        .await
        .expect("the store answers")
}

fn json(outcome: &OutcomeBody) -> serde_json::Value {
    serde_json::to_value(outcome).expect("json")
}

// ── The session's waiting calls ────────────────────────────────────────

#[tokio::test]
async fn the_list_is_the_sessions_own_calls_kept_and_held() {
    let store = approval::in_memory();
    let crypto = crypto();
    keep(&*store, &crypto, "kept-1", &ours()).await;
    let sending = keep(&*store, &crypto, "kept-2", &ours()).await;
    send(&*store, sending).await;
    store
        .store(&card("held-1", &ours(), false))
        .await
        .expect("held");
    // Another session of the vault, and another vault.
    keep(&*store, &crypto, "theirs-1", &scope_of("org", "ws", "s2")).await;
    store
        .store(&card("theirs-2", &scope_of("org", "ws", "s2"), false))
        .await
        .expect("held");
    keep(&*store, &crypto, "theirs-3", &scope_of("org", "ws2", "s1")).await;

    let mut rows: Vec<serde_json::Value> = waiting_of(&*store, &ours())
        .await
        .expect("the store answers")
        .iter()
        .map(pending_approval_row)
        .collect();
    rows.sort_by_key(|row| row["id"].as_str().map(str::to_string));
    let read: Vec<(&str, bool, &str)> = rows
        .iter()
        .map(|row| {
            (
                row["id"].as_str().unwrap(),
                row["kept"].as_bool().unwrap(),
                row["state"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        read,
        [
            ("held-1", false, "waiting"),
            ("kept-1", true, "waiting"),
            ("kept-2", true, "sending"),
        ]
    );
    for row in &rows {
        assert!(row["sendFailure"].is_null(), "{row}");
        assert_eq!(row["session"]["id"], "s1");
    }
}

/// What `GET /internal/approvals/pending` answers too: the row is one
/// function for both lists.
#[tokio::test]
async fn a_row_says_the_last_approval_did_not_reach_the_service() {
    let mut unreachable = card("kept-1", &ours(), true);
    if let Some(kept) = unreachable.kept.as_mut() {
        kept.unreachable = true;
    }
    let pending = crate::pending_answer(&[unreachable, card("held-1", &ours(), false)]);
    let rows = pending.0["requests"].as_array().expect("rows");
    assert_eq!(rows[0]["kept"], true);
    assert_eq!(rows[0]["state"], "waiting");
    assert_eq!(rows[0]["sendFailure"], "unreachable");
    assert_eq!(rows[1]["kept"], false);
    assert_eq!(rows[1]["state"], "waiting");
    assert!(rows[1]["sendFailure"].is_null());
}

/// The list a person's page reads shows a call's address with the
/// credentials of its query masked. The list a program answers from, and
/// the agent's own, keep the call as it was sent.
#[tokio::test]
async fn a_persons_page_never_reads_the_credentials_of_a_calls_query() {
    let mut held = card("held-1", &ours(), false);
    held.path = "/v1/things?key=LIVE-KEY&X-Amz-Signature=LIVE-SIG&page=2".to_string();
    let plain = card("held-2", &ours(), false);
    let pending = [held, plain];

    let page = crate::internal::page_answer(&pending);
    let rows = page.0["requests"].as_array().expect("rows");
    assert_eq!(
        rows[0]["path"],
        "/v1/things?key=***&X-Amz-Signature=***&page=2"
    );
    assert_eq!(
        rows[0]["url"],
        "https://api.example.com/v1/things?key=***&X-Amz-Signature=***&page=2"
    );
    assert!(!page.0.to_string().contains("LIVE-"), "{}", page.0);
    // A call with no query reads as it is, and the rest of a row is the
    // one both lists give.
    assert_eq!(rows[1]["path"], "/v1/things/held-2");
    assert_eq!(rows[1], approval::pending_approval_row(&pending[1]));
    assert_eq!(page.0["timeoutSeconds"], approval::APPROVAL_TIMEOUT_SECS);

    let program = crate::pending_answer(&pending);
    assert_eq!(
        program.0["requests"][0]["path"],
        "/v1/things?key=LIVE-KEY&X-Amz-Signature=LIVE-SIG&page=2"
    );
}

// ── The outcome of one call ────────────────────────────────────────────

#[tokio::test]
async fn a_waiting_call_reads_as_the_agents_object_without_the_approve_link() {
    let store = approval::in_memory();
    let crypto = crypto();
    let card = keep(&*store, &crypto, "a1", &ours()).await;

    let outcome = read(&*store, &crypto, &ours(), "a1").await.expect("found");
    assert_eq!(
        json(&outcome),
        serde_json::json!({
            "id": "a1",
            "state": "waiting",
            "method": "POST",
            "host": "api.example.com",
            "path": "/v1/things/a1",
            "createdAt": format_unix_ts(card.created_at),
            "expiresAt": format_unix_ts(card.expires_at),
            "readAgain": false,
            "answer": null,
        })
    );

    send(&*store, card).await;
    let outcome = read(&*store, &crypto, &ours(), "a1").await.expect("found");
    assert_eq!(outcome.state, "sending");
    assert_eq!(outcome.answer, None);
}

#[tokio::test]
async fn an_id_that_is_not_a_kept_call_of_this_session_is_not_there() {
    let store = approval::in_memory();
    let crypto = crypto();
    let waiting = keep(&*store, &crypto, "a1", &ours()).await;
    let settled = keep(&*store, &crypto, "a2", &ours()).await;
    answered(&*store, &crypto, settled, &answer(Vec::new(), b"ok")).await;
    // A held call's answer comes on its own connection.
    store
        .store(&card("held-1", &ours(), false))
        .await
        .expect("held");

    for id in ["a1", "a2"] {
        for other in [
            scope_of("org", "ws", "s2"),
            scope_of("org", "ws2", "s1"),
            scope_of("org2", "ws", "s1"),
        ] {
            assert_eq!(read(&*store, &crypto, &other, id).await, None, "{id}");
            // Not there, so never waited on either.
            let asked = Instant::now();
            let waited = outcome_of(&*store, &crypto, &other, id, Duration::from_secs(30))
                .await
                .expect("the store answers");
            assert_eq!(waited, None, "{id}");
            assert!(asked.elapsed() < Duration::from_secs(5), "{id}");
        }
    }
    for id in ["held-1", "nope"] {
        assert_eq!(read(&*store, &crypto, &ours(), id).await, None, "{id}");
    }
    // Another session's read collected nothing.
    let record = store
        .settled("org", "ws", "a2")
        .await
        .expect("the store answers")
        .expect("settled");
    assert!(!record.collected);
    assert!(read(&*store, &crypto, &ours(), &waiting.id).await.is_some());
}

#[tokio::test]
async fn an_answered_call_reads_its_answer_and_is_collected() {
    let store = approval::in_memory();
    let crypto = crypto();
    let card = keep(&*store, &crypto, "a1", &ours()).await;
    let fingerprint = card.kept.as_ref().expect("kept").fingerprint.clone();
    let service = answer(
        vec![
            header("content-type", b"application/json"),
            header("x-many", b"one"),
            header("x-many", b"two"),
            // Not text: it has no place in the object.
            header("x-bytes", &[0xff, 0xfe]),
            header("x-latin", "caf\u{e9}".as_bytes()),
        ],
        br#"{"made":true}"#,
    );
    let before = unix_now();
    answered(&*store, &crypto, card, &service).await;

    let outcome = read(&*store, &crypto, &ours(), "a1").await.expect("found");
    let record = store
        .settled("org", "ws", "a1")
        .await
        .expect("the store answers")
        .expect("settled");
    assert_eq!(outcome.state, "answered");
    // The record's own end, not the card's.
    assert_eq!(outcome.expires_at, format_unix_ts(record.expires_at));
    assert!(record.expires_at >= before + SETTLED_SECS);
    assert_eq!(
        json(&outcome)["answer"],
        serde_json::json!({
            "status": 201,
            "headers": {
                "content-type": "application/json",
                "x-latin": "caf\u{e9}",
                "x-many": "one, two",
            },
            "body": r#"{"made":true}"#,
            "bodyEncoding": "utf8",
            "bodyKept": true,
        })
    );
    // Collected: the same call sent again is a new call.
    assert!(record.collected);
    assert!(!outcome.read_again);
    assert_eq!(store.same_call("org", "ws", "s1", &fingerprint).await, None);
    // Read again inside its time, it answers the same.
    assert_eq!(read(&*store, &crypto, &ours(), "a1").await, Some(outcome));
}

/// A pool that is never asked: dropping a kept answer writes no record.
fn no_database() -> sqlx::PgPool {
    sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(50))
        .connect_lazy("postgres://unused:unused@127.0.0.1:9/unused")
        .expect("lazy pool")
}

/// A read its service answered says that the same call gets this answer
/// again, and reading it by its id collects nothing. Once its agent dropped
/// it, it reads the same answer and says so no longer.
#[tokio::test]
async fn an_answered_read_says_it_is_read_again_until_its_agent_drops_it() {
    let store = approval::in_memory();
    let crypto = crypto();
    let card = keep_read(&*store, &crypto, "a1", &ours()).await;
    let fingerprint = card.kept.as_ref().expect("kept").fingerprint.clone();
    let service = answer(vec![header("content-type", b"application/json")], b"{}");
    answered(&*store, &crypto, card, &service).await;

    for _ in 0..2 {
        let outcome = read(&*store, &crypto, &ours(), "a1").await.expect("found");
        assert_eq!(outcome.state, "answered");
        assert_eq!(json(&outcome)["readAgain"], true);
        assert!(outcome.answer.is_some());
        assert_eq!(
            store
                .same_call("org", "ws", "s1", &fingerprint)
                .await
                .as_deref(),
            Some("a1")
        );
    }

    let dropped = proxy::kept::cancel(&*store, &no_database(), "org", "ws", "s1", "a1").await;
    assert_eq!(dropped, Cancel::Dropped);
    let outcome = read(&*store, &crypto, &ours(), "a1").await.expect("found");
    assert_eq!(outcome.state, "answered");
    assert_eq!(json(&outcome)["readAgain"], false);
    assert!(outcome.answer.is_some());
    assert_eq!(store.same_call("org", "ws", "s1", &fingerprint).await, None);
}

#[tokio::test]
async fn a_body_that_is_not_text_comes_back_as_base64() {
    let store = approval::in_memory();
    let crypto = crypto();
    let card = keep(&*store, &crypto, "a1", &ours()).await;
    let bytes = [0x89, b'P', b'N', b'G', 0x00, 0xff];
    answered(&*store, &crypto, card, &answer(Vec::new(), &bytes)).await;

    let outcome = read(&*store, &crypto, &ours(), "a1").await.expect("found");
    let answer = outcome.answer.expect("an answer");
    assert_eq!(answer.body_encoding, BodyEncoding::Base64);
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(&answer.body)
            .expect("base64"),
        bytes
    );
    assert!(answer.body_kept);
}

/// JSON spells a control character in six bytes. Text full of them would
/// reach its reader six times its size, past what a client reads of one
/// answer, so it is written as bytes are.
#[tokio::test]
async fn text_with_control_characters_comes_back_as_base64() {
    let store = approval::in_memory();
    let crypto = crypto();
    let card = keep(&*store, &crypto, "a1", &ours()).await;
    let bytes = vec![0x01; proxy::kept::BODY_MAX];
    answered(&*store, &crypto, card, &answer(Vec::new(), &bytes)).await;

    let outcome = read(&*store, &crypto, &ours(), "a1").await.expect("found");
    let written = serde_json::to_string(&outcome).expect("json").len();
    assert!(
        written < 2 * proxy::kept::BODY_MAX,
        "the largest answer is {written} bytes of JSON"
    );
    let answer = outcome.answer.expect("an answer");
    assert_eq!(answer.body_encoding, BodyEncoding::Base64);
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(&answer.body)
            .expect("base64"),
        bytes
    );
}

/// A tab and the ends of lines are what text is made of: they stay text.
#[tokio::test]
async fn text_with_tabs_and_line_ends_stays_text() {
    let store = approval::in_memory();
    let crypto = crypto();
    let card = keep(&*store, &crypto, "a1", &ours()).await;
    let text = "name\tcount\r\nfirst\t1\nna\u{ef}ve \"quoted\"\n";
    answered(&*store, &crypto, card, &answer(Vec::new(), text.as_bytes())).await;

    let outcome = read(&*store, &crypto, &ours(), "a1").await.expect("found");
    let answer = outcome.answer.expect("an answer");
    assert_eq!(answer.body_encoding, BodyEncoding::Utf8);
    assert_eq!(answer.body, text);
}

/// What a reader must be ready for: the largest answer, of the text JSON
/// writes longest (a quote takes two bytes), is twice its size and no more.
#[tokio::test]
async fn the_largest_text_answer_is_twice_its_size_in_json_at_most() {
    let store = approval::in_memory();
    let crypto = crypto();
    let card = keep(&*store, &crypto, "a1", &ours()).await;
    let quotes = vec![b'"'; proxy::kept::BODY_MAX];
    answered(&*store, &crypto, card, &answer(Vec::new(), &quotes)).await;

    let outcome = read(&*store, &crypto, &ours(), "a1").await.expect("found");
    let written = serde_json::to_string(&outcome).expect("json").len();
    assert!(
        written < 2 * proxy::kept::BODY_MAX + 1024,
        "the largest answer is {written} bytes of JSON"
    );
    let answer = outcome.answer.expect("an answer");
    assert_eq!(answer.body_encoding, BodyEncoding::Utf8);
    assert_eq!(answer.body.len(), proxy::kept::BODY_MAX);
}

#[tokio::test]
async fn an_answer_over_the_cap_keeps_its_status_and_headers_only() {
    let store = approval::in_memory();
    let crypto = crypto();
    let card = keep(&*store, &crypto, "a1", &ours()).await;
    let call = call("a1");
    let large = hyper::Response::builder()
        .status(200)
        .header("content-type", "application/octet-stream")
        .body(Body::from(vec![b'x'; proxy::kept::BODY_MAX + 1]))
        .expect("an answer");
    let captured = Answer::capture(&call, large).await.expect("read");
    answered(&*store, &crypto, card, &captured).await;

    let outcome = read(&*store, &crypto, &ours(), "a1").await.expect("found");
    assert_eq!(
        json(&outcome)["answer"],
        serde_json::json!({
            "status": 200,
            "headers": { "content-type": "application/octet-stream" },
            "body": "",
            "bodyEncoding": "utf8",
            "bodyKept": false,
        })
    );
}

#[tokio::test]
async fn an_address_form_answer_has_its_links_through_the_gateway() {
    let store = approval::in_memory();
    let crypto = crypto();
    let card = keep(&*store, &crypto, "a1", &ours()).await;
    let service = Answer {
        address: Some(AddressForm {
            base: "https://gw.example/".to_string(),
            upstream: "api.example.com".to_string(),
        }),
        ..answer(
            vec![
                header("location", b"/v1/things/9"),
                header(
                    "link",
                    b"<https://api.example.com/v1/things?page=2>; rel=\"next\"",
                ),
                header("set-cookie", b"sid=1"),
            ],
            b"",
        )
    };
    answered(&*store, &crypto, card, &service).await;

    let outcome = read(&*store, &crypto, &ours(), "a1").await.expect("found");
    assert_eq!(
        json(&outcome)["answer"]["headers"],
        serde_json::json!({
            "location": "https://gw.example/api.example.com/v1/things/9",
            "link": "<https://gw.example/api.example.com/v1/things?page=2>; rel=\"next\"",
        })
    );
}

#[tokio::test]
async fn a_call_that_ended_with_no_answer_reads_its_word() {
    let store = approval::in_memory();
    let crypto = crypto();
    for (id, outcome, collected) in [
        // Told to the same call sent again, so read once it is collected.
        ("denied", Outcome::Denied, true),
        ("expired", Outcome::Expired, true),
        ("unknown", Outcome::Unknown, true),
        // Never told to the same call: its agent cancelled it.
        ("cancelled", Outcome::Cancelled, false),
    ] {
        let card = keep(&*store, &crypto, id, &ours()).await;
        ended(&*store, card, outcome).await;
        let read = read(&*store, &crypto, &ours(), id).await.expect("found");
        assert_eq!(read.state, id);
        assert_eq!(read.answer, None);
        let record = store
            .settled("org", "ws", id)
            .await
            .expect("the store answers")
            .expect("settled");
        assert_eq!(record.collected, collected, "{id}");
    }
}

#[tokio::test]
async fn an_answer_that_does_not_open_reads_as_unknown() {
    let store = approval::in_memory();
    let crypto = crypto();
    let card = keep(&*store, &crypto, "a1", &ours()).await;
    let card = send(&*store, card).await;
    assert!(proxy::kept::settle(&*store, &card, Outcome::Answered, Some("not sealed")).await);

    let outcome = read(&*store, &crypto, &ours(), "a1").await.expect("found");
    assert_eq!(outcome.state, "unknown");
    assert_eq!(outcome.answer, None);
    let record = store
        .settled("org", "ws", "a1")
        .await
        .expect("the store answers")
        .expect("settled");
    assert!(record.collected);
}

#[tokio::test]
async fn a_wait_answers_as_soon_as_the_state_changes() {
    let store = approval::in_memory();
    let crypto = Arc::new(crypto());
    let wait = |id: &'static str| {
        let (store, crypto) = (Arc::clone(&store), Arc::clone(&crypto));
        tokio::spawn(async move {
            let asked = Instant::now();
            let outcome = outcome_of(&*store, &crypto, &ours(), id, Duration::from_secs(30))
                .await
                .expect("the store answers");
            (outcome.expect("found").state, asked.elapsed())
        })
    };

    // Approved: it is being sent.
    let card = keep(&*store, &crypto, "a1", &ours()).await;
    let waiting = wait("a1");
    tokio::time::sleep(Duration::from_millis(100)).await;
    let card = send(&*store, card).await;
    let (state, took) = waiting.await.expect("joined");
    assert_eq!(state, "sending");
    assert!(took < Duration::from_secs(10), "{took:?}");

    // Sent: it is answered.
    let waiting = wait("a1");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        proxy::kept::settle_answered(&*store, &crypto, &card, &answer(Vec::new(), b"ok")).await
    );
    let (state, took) = waiting.await.expect("joined");
    assert_eq!(state, "answered");
    assert!(took < Duration::from_secs(10), "{took:?}");

    // Settled: there is nothing left to wait for.
    let (state, took) = wait("a1").await.expect("joined");
    assert_eq!(state, "answered");
    assert!(took < Duration::from_secs(10), "{took:?}");
}

#[tokio::test]
async fn a_wait_ends_at_its_cap_with_the_call_as_it_stands() {
    let store = approval::in_memory();
    let crypto = crypto();
    keep(&*store, &crypto, "a1", &ours()).await;

    let asked = Instant::now();
    let outcome = outcome_of(&*store, &crypto, &ours(), "a1", Duration::from_secs(1))
        .await
        .expect("the store answers");
    let took = asked.elapsed();
    assert_eq!(outcome.expect("found").state, "waiting");
    assert!(took >= Duration::from_secs(1), "{took:?}");
    assert!(took < Duration::from_secs(10), "{took:?}");

    // No wait asked for: none made.
    let asked = Instant::now();
    assert!(read(&*store, &crypto, &ours(), "a1").await.is_some());
    assert!(asked.elapsed() < Duration::from_millis(500));
}

// ── The cancel of one call ─────────────────────────────────────────────

async fn parts(response: Response) -> (StatusCode, serde_json::Value) {
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 4 * 1024 * 1024)
        .await
        .expect("a body");
    (status, serde_json::from_slice(&bytes).unwrap_or_default())
}

fn code(body: &serde_json::Value) -> Option<&str> {
    body["error"]["code"].as_str()
}

#[tokio::test]
async fn a_cancel_says_whether_it_was_this_one() {
    let (status, body) = parts(cancel_answer(Cancel::Now)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, serde_json::json!({ "cancelled": "now" }));

    let (status, body) = parts(cancel_answer(Cancel::Already)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, serde_json::json!({ "cancelled": "already" }));

    let (status, body) = parts(cancel_answer(Cancel::Dropped)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, serde_json::json!({ "cancelled": "dropped" }));

    let (status, body) = parts(cancel_answer(Cancel::NotFound)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(code(&body), Some("NOT_FOUND"));

    let (status, body) = parts(cancel_answer(Cancel::Conflict)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(code(&body), Some("CONFLICT"));

    // Not cancelled: the API reads this as the gateway not answering.
    let (status, body) = parts(cancel_answer(Cancel::Unrecorded)).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(code(&body), Some("UNAVAILABLE"));

    // Not dropped either: never "dropped" for an answer that is still read.
    let (status, body) = parts(cancel_answer(Cancel::Undropped)).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(code(&body), Some("UNAVAILABLE"));
}

// ── The session, checked ───────────────────────────────────────────────

#[tokio::test]
async fn a_session_that_is_not_live_is_403_and_an_unread_one_503() {
    for not_live in [SessionNow::Paused, SessionNow::Over] {
        let Err(unserved) = live_in(Ok(not_live), "ws") else {
            panic!("served a session that is not live");
        };
        let (status, body) = parts(unserved.into_response()).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(code(&body), Some("FORBIDDEN"));
    }
    let Err(unserved) = live_in(Err(anyhow::anyhow!("no database")), "ws") else {
        panic!("served a session that could not be read");
    };
    let (status, body) = parts(unserved.into_response()).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(code(&body), Some("UNAVAILABLE"));
}

// ── The routes, whole ──────────────────────────────────────────────────

/// One request through the door's router, with the secret when `secret`.
async fn ask(
    state: &GatewayState,
    method: Method,
    path: &str,
    secret: bool,
) -> (StatusCode, serde_json::Value) {
    install_secret();
    let mut request = Request::builder().method(method).uri(path);
    if secret {
        request = request.header(context::auth::INTERNAL_SECRET_HEADER, SECRET);
    }
    let response = routes()
        .with_state(state.clone())
        .oneshot(request.body(Body::empty()).expect("a request"))
        .await
        .expect("an answer");
    parts(response).await
}

/// The three routes, for `query`.
fn doors(query: &str) -> [(Method, String); 3] {
    [
        (Method::GET, format!("/internal/approvals/session?{query}")),
        (
            Method::GET,
            format!("/internal/approvals/a1/outcome?{query}"),
        ),
        (Method::DELETE, format!("/internal/approvals/a1?{query}")),
    ]
}

#[tokio::test]
async fn every_route_needs_the_secret() {
    let state = state(context::PolicyEngine::test_stub()).await;
    for (method, path) in doors("workspaceId=ws&sessionId=s1") {
        let (status, _) = ask(&state, method, &path, false).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path}");
    }
}

#[tokio::test]
async fn a_query_out_of_shape_is_400_before_anything_is_read() {
    // The pool is lazy and never connects: the query is refused first.
    let state = state(context::PolicyEngine::test_stub()).await;
    for bad in [
        "",
        "workspaceId=ws",
        "sessionId=s1",
        // A field the routes do not take.
        "workspaceId=ws&sessionId=s1&userId=u1",
        // An id that is not usable.
        "workspaceId=&sessionId=s1",
        "workspaceId=ws&sessionId=%20",
    ] {
        for (method, path) in doors(bad) {
            let (status, body) = ask(&state, method, &path, true).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
            assert_eq!(code(&body), Some("INVALID_QUERY"), "{path}");
        }
    }
    // Only the outcome takes a wait, of 0 to 30 whole seconds.
    for bad in ["31", "255", "256", "-1", "1.5", "soon", ""] {
        let path = format!("/internal/approvals/a1/outcome?workspaceId=ws&sessionId=s1&wait={bad}");
        let (status, body) = ask(&state, Method::GET, &path, true).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
        assert_eq!(code(&body), Some("INVALID_QUERY"), "{path}");
    }
    for path in [
        "/internal/approvals/session?workspaceId=ws&sessionId=s1&wait=1",
        "/internal/approvals/a1?workspaceId=ws&sessionId=s1&wait=1",
    ] {
        let method = if path.contains("/session?") {
            Method::GET
        } else {
            Method::DELETE
        };
        let (status, body) = ask(&state, method, path, true).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
        assert_eq!(code(&body), Some("INVALID_QUERY"), "{path}");
    }
}

/// A state over the test database, reset under `prefix`, with one
/// organization, two vaults, and a live session on each. `None` when no
/// test database is set.
struct World {
    state: GatewayState,
    org: String,
    vault: String,
    session: String,
    other_vault: String,
    other_session: String,
}

async fn world(prefix: &str) -> Option<World> {
    let pool = fixtures::test_pool().await?;
    let like = format!("{prefix}%");
    fixtures::reset_sessions(&pool, prefix).await;
    for sql in [
        "DELETE FROM audit_logs WHERE organization_id LIKE $1",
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
    let world = World {
        state: state(context::PolicyEngine::test_with_pool(
            pool.clone(),
            Duration::from_secs(1),
        ))
        .await,
        org: format!("{prefix}org"),
        vault: format!("{prefix}v1"),
        session: format!("{prefix}s1"),
        other_vault: format!("{prefix}v2"),
        other_session: format!("{prefix}s2"),
    };
    fixtures::org(&pool, &world.org).await;
    for (vault, session) in [
        (&world.vault, &world.session),
        (&world.other_vault, &world.other_session),
    ] {
        fixtures::workspace(&pool, vault, &world.org).await;
        fixtures::vault_profile(&pool, vault, &world.org).await;
        fixtures::session_row(&pool, session, vault, &world.org).await;
    }
    Some(world)
}

impl World {
    fn query(&self, vault: &str, session: &str) -> String {
        format!("workspaceId={vault}&sessionId={session}")
    }

    fn scope(&self) -> Scope {
        scope_of(&self.org, &self.vault, &self.session)
    }
}

#[tokio::test]
async fn a_session_that_is_not_live_in_the_vault_is_403_on_every_route() {
    let Some(world) = world("sessappr1").await else {
        return;
    };
    let store = &*world.state.approval_store;
    keep(
        store,
        &world.state.policy_engine.crypto,
        "a1",
        &world.scope(),
    )
    .await;
    for query in [
        // A live session, of another vault.
        world.query(&world.vault, &world.other_session),
        world.query(&world.other_vault, &world.session),
        // No such session, and no such vault.
        world.query(&world.vault, "sessappr1nope"),
        world.query("sessappr1nope", &world.session),
    ] {
        for (method, path) in doors(&query) {
            let (status, body) = ask(&world.state, method, &path, true).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{path}");
            assert_eq!(code(&body), Some("FORBIDDEN"), "{path}");
        }
    }
    // Nothing was cancelled on the way.
    assert!(read(store, &crypto(), &world.scope(), "a1").await.is_some());
}

#[tokio::test]
async fn a_live_session_lists_reads_and_cancels_its_own_calls_only() {
    let Some(world) = world("sessappr2").await else {
        return;
    };
    let store = &*world.state.approval_store;
    let crypto = &world.state.policy_engine.crypto;
    let ours = world.query(&world.vault, &world.session);
    let theirs = world.query(&world.other_vault, &world.other_session);
    keep(store, crypto, "a1", &world.scope()).await;
    let sent = keep(store, crypto, "a2", &world.scope()).await;
    answered(store, crypto, sent, &answer(Vec::new(), b"done")).await;

    // The list.
    let (status, body) = ask(
        &world.state,
        Method::GET,
        &format!("/internal/approvals/session?{ours}"),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let rows = body["requests"].as_array().expect("rows");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["id"], "a1");
    assert_eq!(rows[0]["kept"], true);
    assert_eq!(rows[0]["state"], "waiting");
    let (status, body) = ask(
        &world.state,
        Method::GET,
        &format!("/internal/approvals/session?{theirs}"),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, serde_json::json!({ "requests": [] }));

    // The outcome.
    let (status, body) = ask(
        &world.state,
        Method::GET,
        &format!("/internal/approvals/a2/outcome?{ours}&wait=30"),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["state"], "answered");
    assert_eq!(body["answer"]["body"], "done");
    assert!(body.get("approveUrl").is_none());
    let (status, body) = ask(
        &world.state,
        Method::GET,
        &format!("/internal/approvals/a1/outcome?{ours}"),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["state"], "waiting");

    // Another live session reads and cancels none of them.
    for (method, path) in [
        (
            Method::GET,
            format!("/internal/approvals/a1/outcome?{theirs}"),
        ),
        (
            Method::GET,
            format!("/internal/approvals/a2/outcome?{theirs}"),
        ),
        (Method::DELETE, format!("/internal/approvals/a1?{theirs}")),
        (Method::DELETE, format!("/internal/approvals/a2?{theirs}")),
        (
            Method::GET,
            format!("/internal/approvals/nope/outcome?{ours}"),
        ),
        (Method::DELETE, format!("/internal/approvals/nope?{ours}")),
    ] {
        let (status, body) = ask(&world.state, method, &path, true).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
        assert_eq!(code(&body), Some("NOT_FOUND"), "{path}");
    }

    // The cancel.
    let cancel = format!("/internal/approvals/a1?{ours}");
    let (status, body) = ask(&world.state, Method::DELETE, &cancel, true).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, serde_json::json!({ "cancelled": "now" }));
    let (status, body) = ask(&world.state, Method::DELETE, &cancel, true).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, serde_json::json!({ "cancelled": "already" }));
    let (status, body) = ask(
        &world.state,
        Method::GET,
        &format!("/internal/approvals/a1/outcome?{ours}"),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["state"], "cancelled");
    // Recorded once, for the cancel that cancelled it: not for the one
    // after it, and not for what the other session asked.
    let recorded: Vec<serde_json::Value> =
        sqlx::query_scalar("SELECT metadata FROM audit_logs WHERE organization_id = $1")
            .bind(&world.org)
            .fetch_all(&world.state.policy_engine.pool)
            .await
            .expect("the audit rows");
    assert_eq!(
        recorded,
        vec![serde_json::json!({
            "sessionId": world.session,
            "vaultId": world.vault,
            "by": "session",
            "cancelledApprovalId": "a1",
        })]
    );
    // One that was sent is not cancelled.
    let (status, body) = ask(
        &world.state,
        Method::DELETE,
        &format!("/internal/approvals/a2?{ours}"),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(code(&body), Some("CONFLICT"));
}
