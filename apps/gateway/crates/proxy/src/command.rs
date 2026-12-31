//! A whole command a person approved, as the forward pipeline meets it.
//!
//! What a pass is and what bounds it: [`approval::command`]. Here is where
//! a call gets its command ([`of`]), where a person's approval of one is
//! taken ([`approve`]), and where a call that would ask a person finds the
//! pass that lets it go ([`pass`]).
//!
//! A call of a command that cannot be kept is not held on its connection
//! either. It gets a card with no call behind it
//! ([`kept::keep_for_command`]), its agent is answered at once, and the
//! command is the one thing a person can approve: the command run again
//! sends the call.
//!
//! Only a hold a rule asked for is ever skipped. A block, a rate limit, a
//! session that ended and a service taken out are decided before a pass is
//! looked for, as for any request. And a request whose answer carries a
//! secret (`policy_engine::secret_read`) belongs to no command: a person
//! sees that one request, whatever else they approved.

use approval::command::{Command, Pass, PassKey};
use approval::{ApprovalDecision, ApprovalStore, DecisionOutcome, PendingApproval};
use common::exec_run::{self, ExecRun};
use context::ProxyContext;
use hyper::HeaderMap;

use crate::kept::{self, Call, Decided, Origin};

/// Whether a call only reads, as the approval of a command sees it: a read
/// as a kept call's answer is judged ([`kept::is_read`]), and a request of
/// git's clone or fetch, which git sends as a `POST`
/// ([`crate::git_ops::reads`]). So a clone approved on its first request is
/// covered whole. `body` is the call's whole body, when the gateway read it
/// whole.
///
/// A push's ref discovery is a `GET`, and reads: the push itself asks a
/// person again, with a card that shows what it pushes.
#[must_use]
pub fn reads(host: &str, method: &str, path: &str, body: Option<&[u8]>) -> bool {
    kept::is_read(host, method, path) || crate::git_ops::reads(method, path, body)
}

/// Whether a run of a command made the call from `origin` with `headers`
/// (`onecli exec` said one), whether or not the call has a command a person
/// could approve ([`of`]).
#[must_use]
pub fn in_a_run(origin: &Origin<'_>, headers: &HeaderMap) -> bool {
    origin.exec_run.is_some()
        || exec_run::HEADERS
            .iter()
            .any(|name| headers.contains_key(*name))
}

/// The command a call from `origin` with `headers` belongs to, when it goes
/// out with a credential of its session (`decided`). The call's own headers
/// outrank what its connection said, as they do for a service. `reads` is
/// whether the call only reads ([`reads`]).
///
/// `None` with no credential: a pass covers one service, and a call that
/// uses none has nothing a person could approve a command for.
#[must_use]
pub fn of(
    origin: &Origin<'_>,
    headers: &HeaderMap,
    decided: &Decided,
    reads: bool,
) -> Option<Command> {
    let service = decided.service()?;
    let said = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    let run = if exec_run::HEADERS
        .iter()
        .any(|name| headers.contains_key(*name))
    {
        // Headers that say half a run, or one that does not read, say no
        // run: the connection's is not used in their place.
        ExecRun::from_headers(said)?
    } else {
        origin.exec_run?.clone()
    };
    Some(Command {
        exact: exact(&run.exact),
        text: run.command,
        run: run.id,
        service,
        reads,
    })
}

/// What tells a command from another ([`Command::exact`]): a digest of its
/// line exactly as it was sent, so the line itself is stored only as it is
/// shown.
fn exact(line: &str) -> String {
    hex::encode(ring::digest::digest(&ring::digest::SHA256, line.as_bytes()))
}

/// What makes two calls of one command the same call when the call itself
/// is not kept ([`kept::keep_for_command`]): the session, the service, the
/// command's line, and what a kept call is told by, less its body, which
/// was not read whole. `call` is the call with no body. Not the run: the
/// command run again before a person answered finds the card it has.
#[must_use]
pub fn fingerprint(call: &Call, session_id: &str, command: &Command) -> String {
    let call = call.fingerprint(session_id);
    let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
    // A name no kept call's fingerprint starts with, and each part with its
    // length.
    for part in [
        b"a call that is not kept".as_slice(),
        call.as_bytes(),
        command.service.as_bytes(),
        command.exact.as_bytes(),
    ] {
        digest.update(&(part.len() as u64).to_le_bytes());
        digest.update(part);
    }
    hex::encode(digest.finish())
}

/// What the pass of `command` for one session is found by.
fn key(organization_id: &str, workspace_id: &str, session_id: &str, command: &Command) -> PassKey {
    // Each part is fed with its length, so no two pairs feed the same
    // bytes.
    let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
    for part in [command.service.as_bytes(), command.exact.as_bytes()] {
        digest.update(&(part.len() as u64).to_le_bytes());
        digest.update(part);
    }
    PassKey {
        organization_id: organization_id.to_string(),
        workspace_id: workspace_id.to_string(),
        session_id: session_id.to_string(),
        command: hex::encode(digest.finish()),
    }
}

/// The pass a call of `command`, made by the session of `ctx`, goes under:
/// taken by the call's run if no run had taken it. `None`: a person is
/// asked, as for any call.
pub async fn pass(
    store: &dyn ApprovalStore,
    ctx: &ProxyContext,
    command: &Command,
) -> Option<Pass> {
    let key = key(
        ctx.organization_id.as_deref()?,
        ctx.workspace_id.as_deref()?,
        ctx.session_id.as_deref()?,
        command,
    );
    store
        .command_pass(&key, &command.run)
        .await
        .filter(|pass| pass.covers(command.reads))
}

/// What became of a person's approval of a command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Approved {
    /// The pass is stored, and the waiting calls it is for are ended.
    Stored,
    /// The card's call belongs to no command: nothing was decided.
    NoCommand,
    /// The card no longer waits (it was answered, it is being sent, or its
    /// connection is gone): nothing was decided for it.
    TooLate,
    /// The pass could not be stored: nothing was decided.
    Unavailable,
}

/// A person (`user_id`) approved the command of `card`'s call.
///
/// One approval is one run of the command, so what it does depends on
/// whether a run is waiting for it:
///
/// - `card` is kept, or has no call behind it: its agent was answered and
///   no connection waits. The call ends unsent and the pass is stored for
///   the next run to take ([`kept::approve_command`]). So does every such
///   call of the same session, service and command that the pass covers
///   ([`kept::end_for_command`]): its agent runs the command again. A call
///   the pass does not cover (a change, when the command was approved on a
///   read) waits on for an answer of its own.
/// - `card` waits on its connection: the run that sent it is still
///   running. The pass is that run's from the start
///   ([`CommandPasses::approve_held_command`](approval::command::CommandPasses)),
///   and the calls of that run that wait on a connection go out now.
///
/// Nothing is decided for a card that no longer waits, and nothing without
/// the pass stored. Either way the answer to `card` and the pass are one
/// step of the store: an agent that reads its call as approved finds the
/// pass, and a second answer to a card neither stores a pass nor touches
/// the first one's.
pub async fn approve(store: &dyn ApprovalStore, card: &PendingApproval, user_id: &str) -> Approved {
    let Some(command) = card.command.as_ref() else {
        return Approved::NoCommand;
    };
    let (org_id, workspace_id) = (card.organization_id.as_str(), card.workspace_id.as_str());
    let pass = Pass {
        approval_id: card.id.clone(),
        triggered_at: approval::format_unix_ts(card.created_at),
        approved_by: Some(user_id.to_string()),
        writes: !command.reads,
    };
    let key = key(org_id, workspace_id, &card.session_id, command);
    let unavailable = |error: anyhow::Error| {
        tracing::warn!(approval_id = %card.id, error = ?error, "an approved command could not be stored");
        Approved::Unavailable
    };

    if card.kept.is_none() {
        match store.approve_held_command(&key, &pass, &command.run).await {
            Ok(true) => {}
            // It was answered meanwhile, or its connection is gone.
            Ok(false) => return Approved::TooLate,
            Err(error) => return unavailable(error),
        }
        let approved = || DecisionOutcome {
            decision: ApprovalDecision::ApproveCommand,
            approved_by: pass.approved_by.clone(),
        };
        let waiting = store.list_pending(org_id, workspace_id).await;
        for other in waiting.iter().filter(|other| {
            other.kept.is_none()
                && same_command(card, command, &pass, other)
                    .is_some_and(|theirs| theirs.run == command.run)
        }) {
            store
                .submit_outcome(org_id, workspace_id, &other.id, approved())
                .await;
        }
        return Approved::Stored;
    }

    // In its holder's hands from here: nobody else answers it meanwhile.
    let Some(claimed) = kept::claim_waiting(store, org_id, workspace_id, &card.id).await else {
        return Approved::TooLate;
    };
    match kept::approve_command(store, &claimed, &key, &pass).await {
        Ok(true) => {}
        // Its claim ran out while the store was asked: somebody else's now.
        Ok(false) => return Approved::TooLate,
        Err(error) => {
            if let Err(error) = store.release(&claimed).await {
                // It waits again when its claim runs out.
                tracing::warn!(approval_id = %card.id, error = ?error, "a kept call could not be given back to wait");
            }
            return unavailable(error);
        }
    }
    let waiting = store.list_pending(org_id, workspace_id).await;
    for other in waiting
        .iter()
        .filter(|other| other.kept.is_some() && same_command(card, command, &pass, other).is_some())
    {
        // In somebody else's hands (being sent, ending): theirs to end.
        if let Some(claimed) = kept::claim_waiting(store, org_id, workspace_id, &other.id).await {
            kept::end_for_command(store, &claimed, pass.approved_by.clone()).await;
        }
    }
    Approved::Stored
}

/// End the waiting call `id`, which a call of `command` was just found to
/// be, when a person approved that command for this run ([`pass`]): the run
/// sends the call, as it does the rest of the command.
///
/// [`approve`] ends the command's waiting calls that it finds. A command may
/// send several calls side by side, and one that looked for a pass just
/// before the approval is kept just after it, where [`approve`] did not see
/// it. Left to wait, it would stop the command its person approved.
pub async fn end_if_approved(
    store: &dyn ApprovalStore,
    ctx: &ProxyContext,
    command: &Command,
    id: &str,
) {
    let (Some(org_id), Some(workspace_id)) =
        (ctx.organization_id.as_deref(), ctx.workspace_id.as_deref())
    else {
        return;
    };
    // The same call of another command waits for an answer of its own.
    let waits_for_it = store
        .get_pending(org_id, workspace_id, id)
        .await
        .and_then(|card| card.command)
        .is_some_and(|theirs| theirs.service == command.service && theirs.exact == command.exact);
    if !waits_for_it {
        return;
    }
    let Some(pass) = pass(store, ctx, command).await else {
        return;
    };
    // In somebody else's hands (being answered, being sent): theirs to end.
    if let Some(claimed) = kept::claim_waiting(store, org_id, workspace_id, id).await {
        kept::end_for_command(store, &claimed, pass.approved_by).await;
    }
}

/// The command of `other`, when it is another waiting call of `card`'s
/// session, service and command that `pass` covers.
fn same_command<'a>(
    card: &PendingApproval,
    command: &Command,
    pass: &Pass,
    other: &'a PendingApproval,
) -> Option<&'a Command> {
    other.command.as_ref().filter(|theirs| {
        other.id != card.id
            && other.session_id == card.session_id
            && theirs.service == command.service
            && theirs.exact == command.exact
            && pass.covers(theirs.reads)
    })
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use approval::kept::{Kept, KeptState, Outcome};
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    use common::service_ref::ServiceRef;

    const RUN: &str = "Zm9vYmFyYmF6cXV4MTIzNA";
    const OTHER_RUN: &str = "b3RoZXJydW5vdGhlcnJ1bg";
    const LINE: &str = "aws s3 cp s3://acme/q4.csv .";

    fn decided(connection: Option<&str>) -> Decided {
        let connection = connection.map(ServiceRef::app_connection);
        Decided::with(connection.is_some(), connection.as_ref(), &[])
    }

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        pairs
            .iter()
            .map(|(name, value)| {
                (
                    hyper::header::HeaderName::from_bytes(name.as_bytes()).expect("a name"),
                    hyper::header::HeaderValue::from_str(value).expect("a value"),
                )
            })
            .collect()
    }

    fn origin(exec_run: Option<&ExecRun>) -> Origin<'_> {
        static TUNNEL: kept::Door<'static> = kept::Door::Tunnel;
        Origin {
            door: &TUNNEL,
            authority: "s3.amazonaws.com",
            proxy_user_pin: None,
            exec_run,
        }
    }

    fn run(id: &str, line: &str) -> ExecRun {
        ExecRun::read(id, &URL_SAFE_NO_PAD.encode(line)).expect("a run")
    }

    /// The command of a call that changes something.
    fn command(run_id: &str, line: &str, service: &str) -> Command {
        Command {
            text: line.to_string(),
            exact: exact(line),
            run: run_id.to_string(),
            service: decided(Some(service)).service().expect("a service"),
            reads: false,
        }
    }

    /// The command of a call that only reads.
    fn read(run_id: &str, line: &str, service: &str) -> Command {
        Command {
            reads: true,
            ..command(run_id, line, service)
        }
    }

    fn session(id: &str) -> ProxyContext {
        ProxyContext::without_token("org", "ws", id, "agent", None)
    }

    #[test]
    fn a_call_gets_its_command_from_its_connection_or_its_own_headers() {
        let aws = decided(Some("aws"));
        let said = run(RUN, LINE);

        let from_name =
            of(&origin(Some(&said)), &HeaderMap::new(), &aws, false).expect("a command");
        assert_eq!(from_name, command(RUN, LINE, "aws"));
        // Whether it only reads is said of the call, and kept with it.
        let reading = of(&origin(Some(&said)), &HeaderMap::new(), &aws, true);
        assert_eq!(reading, Some(read(RUN, LINE, "aws")));

        // Its own headers outrank its connection's.
        let own = headers(&[
            (exec_run::RUN_HEADER, OTHER_RUN),
            (
                exec_run::COMMAND_HEADER,
                &URL_SAFE_NO_PAD.encode("gh pr list"),
            ),
        ]);
        let from_headers = of(&origin(Some(&said)), &own, &aws, false).expect("a command");
        assert_eq!(from_headers, command(OTHER_RUN, "gh pr list", "aws"));
        assert_eq!(of(&origin(None), &own, &aws, false), Some(from_headers));

        // Two lines that show the same on a card are two commands.
        let spaced = run(RUN, "curl -d 'memo=a  b' https://x.test");
        let plain = run(RUN, "curl -d 'memo=a b' https://x.test");
        let command_of = |run: &ExecRun| {
            of(&origin(Some(run)), &HeaderMap::new(), &aws, false).expect("a command")
        };
        assert_eq!(command_of(&spaced).text, command_of(&plain).text);
        assert_ne!(command_of(&spaced).exact, command_of(&plain).exact);
        assert_ne!(
            key("org", "ws", "s1", &command_of(&spaced)),
            key("org", "ws", "s1", &command_of(&plain))
        );
        // The line as sent is not stored: its digest is.
        assert_eq!(command_of(&spaced).exact.len(), 64);

        // Half a run in the headers is no run, whatever the connection said.
        let half = headers(&[(exec_run::RUN_HEADER, OTHER_RUN)]);
        assert_eq!(of(&origin(Some(&said)), &half, &aws, false), None);

        // Nothing said, or no credential to approve it for.
        assert_eq!(of(&origin(None), &HeaderMap::new(), &aws, false), None);
        assert_eq!(
            of(
                &origin(Some(&said)),
                &HeaderMap::new(),
                &decided(None),
                false
            ),
            None
        );
    }

    /// A clone reads with a `POST`, and is a read all the same. A push's
    /// pack is not, and neither is any other `POST`.
    #[test]
    fn a_read_is_a_get_a_head_or_a_request_of_a_clone() {
        for (method, path, reads_it) in [
            ("GET", "/v1/items", true),
            ("HEAD", "/v1/items", true),
            ("POST", "/v1/items", false),
            ("DELETE", "/v1/items/1", false),
            (
                "GET",
                "/acme/api.git/info/refs?service=git-upload-pack",
                true,
            ),
            ("POST", "/acme/api.git/git-upload-pack", true),
            (
                "GET",
                "/acme/api.git/info/refs?service=git-receive-pack",
                true,
            ),
            ("POST", "/acme/api.git/git-receive-pack", false),
        ] {
            assert_eq!(
                reads("github.com", method, path, None),
                reads_it,
                "{method} {path}"
            );
        }
        // A `GET` that acts is no read (`policy_engine::read_that_acts`).
        assert!(!reads(
            "ec2.us-east-1.amazonaws.com",
            "GET",
            "/?Action=TerminateInstances",
            None
        ));
        assert!(reads(
            "acme.s3.us-east-1.amazonaws.com",
            "GET",
            "/q4.csv",
            None
        ));
    }

    /// A call that is not kept is told from another by all a kept call is
    /// told by but its body, and by its command. Never by its run.
    #[test]
    fn a_call_that_is_not_kept_is_the_same_call_in_every_run_of_its_command() {
        let call = |method: &hyper::Method, path: &str| {
            Call::of(
                origin(None),
                "https",
                method,
                path,
                &HeaderMap::new(),
                Vec::new(),
                decided(Some("aws")),
            )
        };
        let put = call(&hyper::Method::PUT, "/acme/q4.csv");
        let base = fingerprint(&put, "s1", &command(RUN, LINE, "aws"));
        assert_eq!(
            base,
            fingerprint(&put, "s1", &command(OTHER_RUN, LINE, "aws"))
        );
        for other in [
            fingerprint(&put, "s2", &command(RUN, LINE, "aws")),
            fingerprint(&put, "s1", &command(RUN, LINE, "gcs")),
            fingerprint(&put, "s1", &command(RUN, "aws s3 sync . s3://acme", "aws")),
            fingerprint(
                &call(&hyper::Method::PUT, "/acme/q3.csv"),
                "s1",
                &command(RUN, LINE, "aws"),
            ),
            fingerprint(
                &call(&hyper::Method::POST, "/acme/q4.csv"),
                "s1",
                &command(RUN, LINE, "aws"),
            ),
            // The kept call it would be, had it been kept.
            put.fingerprint("s1"),
        ] {
            assert_ne!(base, other);
        }
    }

    #[test]
    fn a_pass_is_found_by_its_session_its_service_and_its_command_only() {
        let base = key("org", "ws", "s1", &command(RUN, LINE, "aws"));
        // The run is not part of it: a pass waits for whichever run is first.
        assert_eq!(
            base,
            key("org", "ws", "s1", &command(OTHER_RUN, LINE, "aws"))
        );
        for other in [
            key("org2", "ws", "s1", &command(RUN, LINE, "aws")),
            key("org", "ws2", "s1", &command(RUN, LINE, "aws")),
            key("org", "ws", "s2", &command(RUN, LINE, "aws")),
            key("org", "ws", "s1", &command(RUN, LINE, "gcs")),
            key(
                "org",
                "ws",
                "s1",
                &command(RUN, "aws s3 rm s3://acme/q4.csv", "aws"),
            ),
        ] {
            assert_ne!(base, other);
        }
        // It names neither the service nor the line.
        assert_eq!(base.command.len(), 64);
        assert!(base.command.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    /// A service and a line never read as another pair that joins to the
    /// same text.
    #[test]
    fn a_pass_key_tells_where_the_service_ends() {
        let pair = |service: &str, text: &str| Command {
            text: text.to_string(),
            exact: text.to_string(),
            run: RUN.to_string(),
            service: service.to_string(),
            reads: false,
        };
        assert_ne!(
            key("org", "ws", "s1", &pair("ab", "c")),
            key("org", "ws", "s1", &pair("a", "bc"))
        );
    }

    fn card(id: &str, session: &str, method: &str, command: Option<Command>) -> PendingApproval {
        let now = approval::unix_now();
        PendingApproval {
            id: id.to_string(),
            organization_id: "org".to_string(),
            workspace_id: "ws".to_string(),
            session_id: session.to_string(),
            session_name: "agent".to_string(),
            method: method.to_string(),
            scheme: "https".to_string(),
            host: "s3.amazonaws.com".to_string(),
            path: format!("/{id}"),
            headers: Default::default(),
            body_preview: None,
            summary: None,
            raw_body: None,
            app: None,
            batch: None,
            rule_id: None,
            always_allow_tool: None,
            kept: None,
            command,
            created_at: now,
            expires_at: now + approval::kept::KEEP_SECS,
        }
    }

    fn kept_card(
        id: &str,
        session: &str,
        method: &str,
        command: Option<Command>,
    ) -> PendingApproval {
        PendingApproval {
            kept: Some(Kept {
                fingerprint: format!("fp-{id}"),
                state: KeptState::Waiting,
                log_id: format!("log-{id}"),
                triggered_at: "2026-01-01T00:00:00Z".to_string(),
                unreachable: false,
                command_only: false,
            }),
            ..card(id, session, method, command)
        }
    }

    async fn keep(store: &dyn ApprovalStore, card: &PendingApproval) {
        store.keep(card, "sealed").await.expect("kept");
    }

    async fn outcome_of(store: &dyn ApprovalStore, id: &str) -> Option<Outcome> {
        store
            .settled("org", "ws", id)
            .await
            .expect("the store answers")
            .map(|settled| settled.outcome)
    }

    async fn waits(store: &dyn ApprovalStore, id: &str) -> bool {
        store.get_pending("org", "ws", id).await.is_some()
    }

    #[tokio::test]
    async fn approving_a_command_sends_nothing_and_lets_one_run_through() {
        let store = approval::in_memory();
        let store = &*store;
        let asked = kept_card("a1", "s1", "POST", Some(command(RUN, LINE, "aws")));
        keep(store, &asked).await;

        assert_eq!(approve(store, &asked, "user_1").await, Approved::Stored);
        // Nothing was sent: the call ended, and its stored call is gone.
        assert_eq!(
            outcome_of(store, "a1").await,
            Some(Outcome::CommandApproved)
        );
        assert_eq!(store.kept_call("org", "ws", "a1").await, None);

        // The command run again is a new run: it takes the pass.
        let s1 = session("s1");
        let again = command(OTHER_RUN, LINE, "aws");
        let taken = pass(store, &s1, &again).await.expect("a pass");
        assert_eq!(taken.approval_id, "a1");
        assert_eq!(taken.approved_by.as_deref(), Some("user_1"));
        assert!(pass(store, &s1, &read(OTHER_RUN, LINE, "aws"))
            .await
            .is_some());

        // A third run asks again, and so does every other command, service
        // and session.
        for (session_id, other) in [
            ("s1", command(RUN, LINE, "aws")),
            (
                "s1",
                command(OTHER_RUN, "aws s3 rm s3://acme/q4.csv", "aws"),
            ),
            ("s1", command(OTHER_RUN, LINE, "gcs")),
            ("s2", command(OTHER_RUN, LINE, "aws")),
        ] {
            assert_eq!(pass(store, &session(session_id), &other).await, None);
        }
    }

    #[tokio::test]
    async fn a_command_approved_on_a_read_only_reads() {
        let store = approval::in_memory();
        let store = &*store;
        let reading = kept_card("r1", "s1", "GET", Some(read(RUN, LINE, "aws")));
        let change = kept_card("w1", "s1", "PUT", Some(command(RUN, LINE, "aws")));
        keep(store, &reading).await;
        keep(store, &change).await;

        assert_eq!(approve(store, &reading, "user_1").await, Approved::Stored);
        assert_eq!(
            outcome_of(store, "r1").await,
            Some(Outcome::CommandApproved)
        );
        // The change the person did not see waits on for its own answer.
        assert!(waits(store, "w1").await);
        assert_eq!(outcome_of(store, "w1").await, None);

        let s1 = session("s1");
        assert!(pass(store, &s1, &read(OTHER_RUN, LINE, "aws"))
            .await
            .is_some());
        assert_eq!(
            pass(store, &s1, &command(OTHER_RUN, LINE, "aws")).await,
            None
        );
    }

    #[tokio::test]
    async fn approving_a_command_ends_only_its_own_waiting_calls() {
        let store = approval::in_memory();
        let store = &*store;
        let asked = kept_card("a1", "s1", "POST", Some(command(RUN, LINE, "aws")));
        let same = kept_card("a2", "s1", "GET", Some(read(RUN, LINE, "aws")));
        let earlier_run = kept_card("a3", "s1", "POST", Some(command(OTHER_RUN, LINE, "aws")));
        let other_line = kept_card("b1", "s1", "POST", Some(command(RUN, "aws s3 ls", "aws")));
        let other_service = kept_card("b2", "s1", "POST", Some(command(RUN, LINE, "gcs")));
        let other_session = kept_card("b3", "s2", "POST", Some(command(RUN, LINE, "aws")));
        let no_command = kept_card("b4", "s1", "POST", None);
        for card in [
            &asked,
            &same,
            &earlier_run,
            &other_line,
            &other_service,
            &other_session,
            &no_command,
        ] {
            keep(store, card).await;
        }

        assert_eq!(approve(store, &asked, "user_1").await, Approved::Stored);
        for id in ["a1", "a2", "a3"] {
            assert_eq!(
                outcome_of(store, id).await,
                Some(Outcome::CommandApproved),
                "{id}"
            );
        }
        for id in ["b1", "b2", "b3", "b4"] {
            assert!(waits(store, id).await, "{id}");
            assert_eq!(outcome_of(store, id).await, None, "{id}");
        }
    }

    #[tokio::test]
    async fn approving_a_command_approves_its_held_calls_on_their_connections() {
        let store = approval::in_memory();
        let store = &*store;
        let held = card("h1", "s1", "PUT", Some(command(RUN, LINE, "aws")));
        let decision = store.prepare_wait("org", "ws", "h1").await;
        store.store(&held).await.expect("stored");

        assert_eq!(approve(store, &held, "user_1").await, Approved::Stored);
        let outcome = decision
            .wait(Duration::from_secs(5))
            .await
            .expect("a wait that works")
            .expect("a decision");
        assert_eq!(outcome.decision, ApprovalDecision::ApproveCommand);
        assert_eq!(outcome.approved_by.as_deref(), Some("user_1"));
        // The run that was held goes on under the pass, and it is that
        // run's alone: the command run again asks a person.
        let s1 = session("s1");
        assert_eq!(
            pass(store, &s1, &command(OTHER_RUN, LINE, "aws")).await,
            None
        );
        assert!(pass(store, &s1, &command(RUN, LINE, "aws")).await.is_some());
    }

    /// One approval is one run. With a call that waits on its connection,
    /// the run is that call's: its other held calls go out, and nothing of
    /// another run or of a kept call is answered.
    #[tokio::test]
    async fn approving_a_held_call_s_command_answers_that_run_only() {
        let store = approval::in_memory();
        let store = &*store;
        let held = card("h1", "s1", "PUT", Some(command(RUN, LINE, "aws")));
        let same_run = card("h2", "s1", "PUT", Some(command(RUN, LINE, "aws")));
        let other_run = card("h3", "s1", "PUT", Some(command(OTHER_RUN, LINE, "aws")));
        let kept = kept_card("k1", "s1", "PUT", Some(command(RUN, LINE, "aws")));
        let mut decisions = Vec::new();
        for card in [&held, &same_run, &other_run] {
            decisions.push(store.prepare_wait("org", "ws", &card.id).await);
            store.store(card).await.expect("stored");
        }
        keep(store, &kept).await;

        assert_eq!(approve(store, &held, "user_1").await, Approved::Stored);
        let mut decisions = decisions.into_iter();
        for id in ["h1", "h2"] {
            let outcome = decisions
                .next()
                .expect("a wait")
                .wait(Duration::from_secs(5))
                .await
                .expect("a wait that works")
                .expect("a decision");
            assert_eq!(outcome.decision, ApprovalDecision::ApproveCommand, "{id}");
        }
        // The other run's call still waits on its connection, and the kept
        // call for an answer of its own.
        let other = decisions.next().expect("a wait");
        assert_eq!(
            other
                .wait(Duration::from_millis(200))
                .await
                .expect("a wait that works"),
            None
        );
        assert!(waits(store, "k1").await);
        assert_eq!(outcome_of(store, "k1").await, None);
    }

    /// Two pages read the card of one held call, and both approve its
    /// command. The second answer is too late, and the run keeps the pass
    /// the first one gave it: the rest of it does not ask again.
    #[tokio::test]
    async fn a_second_approval_of_a_held_call_s_command_leaves_the_run_its_pass() {
        let store = approval::in_memory();
        let store = &*store;
        let held = card("h1", "s1", "PUT", Some(command(RUN, LINE, "aws")));
        let _decision = store.prepare_wait("org", "ws", "h1").await;
        store.store(&held).await.expect("stored");

        assert_eq!(approve(store, &held, "user_1").await, Approved::Stored);
        assert_eq!(approve(store, &held, "user_2").await, Approved::TooLate);

        let theirs = pass(store, &session("s1"), &command(RUN, LINE, "aws"))
            .await
            .expect("the run's pass");
        assert_eq!(theirs.approved_by.as_deref(), Some("user_1"));
        assert!(!waits(store, "h1").await);
    }

    /// With no call waiting on a connection the pass is for the next run:
    /// a call of another run that waits on its connection is not let out
    /// beside it, or one approval would be two runs.
    #[tokio::test]
    async fn approving_a_kept_call_s_command_leaves_held_calls_waiting() {
        let store = approval::in_memory();
        let store = &*store;
        let asked = kept_card("a1", "s1", "POST", Some(command(RUN, LINE, "aws")));
        let held = card("h1", "s1", "PUT", Some(command(OTHER_RUN, LINE, "aws")));
        keep(store, &asked).await;
        let decision = store.prepare_wait("org", "ws", "h1").await;
        store.store(&held).await.expect("stored");

        assert_eq!(approve(store, &asked, "user_1").await, Approved::Stored);
        assert_eq!(
            decision
                .wait(Duration::from_millis(200))
                .await
                .expect("a wait that works"),
            None
        );
        assert!(waits(store, "h1").await);
    }

    /// A card that was already answered grants nothing: a second answer,
    /// from a page that was open, is not a second run.
    #[tokio::test]
    async fn approving_the_command_of_a_card_that_no_longer_waits_decides_nothing() {
        let store = approval::in_memory();
        let store = &*store;
        let asked = kept_card("a1", "s1", "POST", Some(command(RUN, LINE, "aws")));
        keep(store, &asked).await;
        assert_eq!(approve(store, &asked, "user_1").await, Approved::Stored);
        let s1 = session("s1");
        assert!(pass(store, &s1, &command(OTHER_RUN, LINE, "aws"))
            .await
            .is_some());

        // The same answer again: the run that took the pass keeps it, and
        // no other run gets a new one.
        assert_eq!(approve(store, &asked, "user_2").await, Approved::TooLate);
        assert_eq!(pass(store, &s1, &command(RUN, LINE, "aws")).await, None);

        // A call that is being sent is in its sender's hands.
        let sending = kept_card("a2", "s1", "POST", Some(command(RUN, "aws s3 ls", "aws")));
        keep(store, &sending).await;
        let claimed = kept::claim_waiting(store, "org", "ws", "a2")
            .await
            .expect("claimed");
        kept::mark_sending(store, claimed, Some("user_1".to_string()))
            .await
            .expect("marked");
        assert_eq!(approve(store, &sending, "user_2").await, Approved::TooLate);
        assert_eq!(
            pass(store, &s1, &command(OTHER_RUN, "aws s3 ls", "aws")).await,
            None
        );

        // A held call whose connection is gone, or that somebody answered
        // meanwhile. Its run may still be going: it gets no pass either.
        let gone = card(
            "h1",
            "s1",
            "PUT",
            Some(command(RUN, "aws s3 rb s3://a", "aws")),
        );
        assert_eq!(approve(store, &gone, "user_1").await, Approved::TooLate);
        for run in [RUN, OTHER_RUN] {
            assert_eq!(
                pass(store, &s1, &command(run, "aws s3 rb s3://a", "aws")).await,
                None,
                "{run}"
            );
        }
    }

    #[tokio::test]
    async fn a_card_with_no_command_decides_nothing() {
        let store = approval::in_memory();
        let store = &*store;
        let asked = kept_card("a1", "s1", "POST", None);
        keep(store, &asked).await;
        assert_eq!(approve(store, &asked, "user_1").await, Approved::NoCommand);
        assert!(waits(store, "a1").await);
    }
}
