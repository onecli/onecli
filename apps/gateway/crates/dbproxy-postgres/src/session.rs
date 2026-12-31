//! One database session: every unit of work judged, then relayed.
//!
//! A **unit** is what the server runs as one: a simple `Query`, or the
//! extended-protocol messages up to a `Sync`. The gateway reads a whole unit
//! from the agent, judges it through [`dbproxy::gate`], and only then sends
//! any of it to the server, so a refused unit never partly runs. Results flow
//! straight back while the gateway watches for the unit's `ReadyForQuery`,
//! which carries the transaction status a refusal must report.
//!
//! Extended-protocol messages are judged by the SQL that will run:
//!
//! - `Parse` is classified when it arrives and remembered by statement name;
//!   preparing runs nothing, so only a statement refused outright is refused
//!   at `Parse`;
//! - `Bind` creates a portal that runs its statement, possibly in parts
//!   (`Execute` with a row limit, or SQL `FETCH`), so `Bind` is judged by
//!   what the statement runs, and running more of a portal is not judged
//!   again (see [`crate::names`] for the one exception);
//! - `Describe`, `Close` and `Flush` run nothing;
//! - `FunctionCall` has no SQL to check and is refused.
//!
//! SQL-level `PREPARE` / `EXECUTE` / `DEALLOCATE` share the server's
//! namespace with the protocol's; [`crate::names`] tracks both, kept in step
//! by the server's own answers.
//!
//! Before each unit the agent session's services are re-read through the connect
//! cache, so a service taken out of the agent session, a changed rule, or an
//! ended agent session reaches database sessions already open, as it reaches
//! HTTP traffic.
//!
//! A connection that sends nothing is never asked again that way, and it
//! can still be sent data: after `LISTEN`, every notification reaches it.
//! So the agent session is watched for as long as the connection is open
//! ([`dbproxy::login::stopped`]). Between units, a connection whose session
//! is over or paused is told so and closed. During a unit, the statement is
//! stopped as well: the server is sent a cancel for this backend, with the
//! key only the gateway holds, and both ends are closed. Closing the socket
//! alone would leave the statement running on someone's database for
//! nobody. What the server had not committed is rolled back by the server.
//!
//! A unit holding `COPY ... FROM STDIN` is followed by the agent's data; the
//! gateway relays it until `CopyDone` / `CopyFail` without judging rows.

use std::time::Duration;

use anyhow::{bail, Context, Result};
use context::PolicyEngine;
use dbproxy::gate::{Gate, RefusalKind, Unit, Verdict};
use dbproxy::limits::{IDLE_TIMEOUT, MAX_UNIT_BYTES};
use dbproxy::login::{self, LoginError};
use dbproxy::parse_pool::ParsePool;
use dbproxy::statement::Classified;
use tokio::io::AsyncWrite;
use tracing::warn;

use crate::cancel;
use crate::classify::{self, Analysis, Effect};
use crate::client::ClientStream;
use crate::front_door::ENGINE;
use crate::names::{self, Draft, Names, Prepared, Sent, Via};
use crate::reason;
use crate::server::{CancelKey, ServerStream};
use crate::wire::{self, Frame, FrameReader, Reader, TxStatus};

/// The most messages one unit may hold before its `Sync`.
const MAX_UNIT_MESSAGES: usize = 10_000;

/// How long a session may sit between units before the gateway closes it.
/// The idle limit applies only while no unit is running: a long query or an
/// approval wait never counts against it.
const IDLE: Duration = IDLE_TIMEOUT;

/// How long each step of stopping a unit may take: the cancel to the
/// server, and the last words to the client. Neither peer is waited for
/// longer: both ends are closed after.
const STOP_WAIT: Duration = Duration::from_secs(5);

/// The watch of this connection's agent session.
type Stopping = std::pin::Pin<Box<dyn std::future::Future<Output = login::Stopped> + Send>>;

/// How the relay of one unit's answers ended.
enum Relayed {
    /// The server said `ReadyForQuery`: whether the unit ran without an
    /// error, and the transaction status it left.
    Ready(bool, TxStatus),
    /// The agent session stopped first. `client_whole` says whether what
    /// the client was sent so far ends on a whole message, so it can still
    /// be told why.
    Stopped {
        why: login::Stopped,
        client_whole: bool,
    },
    /// The unit finished on the server, and the agent session stopped
    /// while the client was not taking its last answers. Nothing runs on
    /// the server, and the client may hold half a message. `succeeded` is
    /// whether the unit ran without an error.
    Unread {
        why: login::Stopped,
        succeeded: bool,
    },
}

/// Why the gateway closes a connection that asked for nothing wrong.
enum Closing {
    /// Its agent session stopped.
    Stopped(login::Stopped),
    /// It was quiet for too long.
    Idle,
    /// The gateway is restarting.
    Restart,
}

impl Closing {
    /// The FATAL a client is told: its code and its words.
    fn goodbye(&self) -> (&'static str, String) {
        match self {
            Self::Stopped(why) => ("28000", LoginError::Stopped(*why).to_string()),
            Self::Idle => (
                "57P05",
                "the session was idle for too long and OneCLI closed it".to_string(),
            ),
            Self::Restart => (
                "57P01",
                "the OneCLI gateway is restarting; reconnect".to_string(),
            ),
        }
    }
}

/// A connection to close, and whether what the client was sent so far ends
/// on a whole message, so it can still be told why.
struct Close {
    why: Closing,
    client_whole: bool,
}

/// Everything a session needs beyond its two streams.
pub struct Session<'a> {
    pub gate: Gate<'a>,
    pub policy_engine: &'a PolicyEngine,
    pub parse_pool: &'a ParsePool,
    pub client: FrameReader<ClientStream>,
    pub server: FrameReader<ServerStream>,
    /// The server's key for this backend, to stop a statement of a session
    /// that stopped. Never sent to the client.
    pub cancel_key: CancelKey,
}

/// One unit as judged: the frames to send, its verdict, and its audit text.
struct Judged {
    frames: Vec<Frame>,
    classified: Classified,
    audit: String,
    /// Changes to the server's prepared statements, applied as it is sent.
    sent: Sent,
    /// Whether the unit ends in a `Sync` (or is a simple query), so the
    /// server answers with `ReadyForQuery`.
    synced: bool,
}

impl Session<'_> {
    /// Run the session until either side closes.
    pub async fn run(self) -> Result<()> {
        // The agent session, for as long as this connection is open.
        let stopped: Stopping = Box::pin(login::stopped(self.gate.login, self.policy_engine));
        self.run_with(stopped).await
    }

    /// [`Self::run`], with the watch of the agent session given: a test
    /// gives one it can fire.
    async fn run_with(mut self, mut stopped: Stopping) -> Result<()> {
        let mut names = Names::default();
        let mut status = TxStatus::Idle;
        let mut shutdown = shutdown::subscribe();
        // The unit being read. It lives outside the wait below so a frame
        // read before another branch wins is never lost: each branch reads at
        // most one whole frame, which the readers keep whole across a
        // cancelled read.
        let mut unit = UnitBuffer::default();
        // Whether a Flush-ended unit was sent and the server has not said
        // `ReadyForQuery` since: its statement may still be running, with
        // no `run_unit` watching it.
        let mut in_flight = false;
        loop {
            let idle = unit.is_empty();
            tokio::select! {
                frame = self.client.next() => match frame? {
                    Some(frame) => {
                        if !unit.push(frame)? {
                            continue;
                        }
                    }
                    None if unit.is_empty() => return Ok(()),
                    None => bail!("the client closed the connection mid-unit"),
                },
                // A unit in progress always completes; only a quiet session
                // times out or yields to a restart.
                () = tokio::time::sleep(IDLE), if idle => {
                    self.close(Close { why: Closing::Idle, client_whole: true }, in_flight).await;
                    return Ok(());
                }
                () = shutdown.wait(), if idle => {
                    self.close(Close { why: Closing::Restart, client_whole: true }, in_flight).await;
                    return Ok(());
                }
                // Between units, and while the client is still sending
                // one: a client that sends half a unit and goes quiet does
                // not outlive its session. While a unit runs, `run_unit`
                // watches.
                why = &mut stopped => {
                    self.close(Close { why: Closing::Stopped(why), client_whole: true }, in_flight).await;
                    return Ok(());
                }
                // A server that speaks between units (a notification, the
                // answers to a Flush-ended unit) is relayed; one that closes
                // ends it.
                frame = self.server.next() => {
                    match frame? {
                        Some(frame) => {
                            names.observe(frame.tag(), &frame.body());
                            if frame.tag() == b'Z' {
                                in_flight = false;
                            }
                            let frame = std::slice::from_ref(&frame);
                            if let Some(why) = self
                                .send_between_units(frame, &mut stopped, &mut shutdown)
                                .await?
                            {
                                self.close(Close { why, client_whole: false }, in_flight).await;
                                return Ok(());
                            }
                            continue;
                        }
                        None => return Ok(()),
                    }
                }
            }
            let frames = unit.take();
            if frames.last().map(Frame::tag) == Some(b'X') {
                // Terminate: pass it on so the server ends cleanly.
                let _ = wire::write_frames(self.server.stream(), &frames).await;
                return Ok(());
            }
            let judged = judge(self.parse_pool, frames, &names).await;
            match self.refresh().await {
                Ok(()) => {
                    match self
                        .run_unit(
                            judged,
                            &mut names,
                            status,
                            &mut stopped,
                            &mut shutdown,
                            &mut in_flight,
                        )
                        .await?
                    {
                        Some(after) => status = after,
                        // Stopped with its session: both ends close.
                        None => return Ok(()),
                    }
                }
                Err(error @ LoginError::Unavailable) => {
                    let refused = self
                        .refuse(
                            judged.synced,
                            status,
                            "57P03",
                            &error.to_string(),
                            &mut stopped,
                            &mut shutdown,
                        )
                        .await?;
                    if let Some(close) = refused {
                        self.close(close, in_flight).await;
                        return Ok(());
                    }
                }
                Err(revoked) => {
                    if in_flight && matches!(revoked, LoginError::Stopped(_)) {
                        self.cancel_statement().await;
                    }
                    self.say_goodbye("28000", &revoked.to_string()).await;
                    return Ok(());
                }
            }
        }
    }

    /// Re-read the session's services through the connect cache.
    async fn refresh(&mut self) -> Result<(), LoginError> {
        self.gate.resolved = login::refresh(
            self.gate.login,
            &ENGINE,
            self.policy_engine,
            self.gate.cache,
        )
        .await?;
        Ok(())
    }

    /// Judge, then run or refuse one unit. Returns the transaction status
    /// after it, or `None` when the agent session stopped while it ran: the
    /// unit was stopped and the connection must close.
    async fn run_unit(
        &mut self,
        judged: Judged,
        names: &mut Names,
        status: TxStatus,
        stopped: &mut Stopping,
        shutdown: &mut shutdown::Signal,
        in_flight: &mut bool,
    ) -> Result<Option<TxStatus>> {
        let unit = Unit {
            classified: judged.classified.clone(),
            normalized: &judged.audit,
        };
        let admitted = match self.gate.judge(&unit).await {
            Verdict::Run(admitted) => admitted,
            Verdict::Refuse(refusal) => {
                let sqlstate = match refusal.kind {
                    RefusalKind::Invalid => "42601",
                    RefusalKind::RateLimited => "53400",
                    RefusalKind::Unavailable => "57P03",
                    RefusalKind::Denied | RefusalKind::NotApproved => "42501",
                };
                let refused = self
                    .refuse(
                        judged.synced,
                        status,
                        sqlstate,
                        &refusal.message,
                        stopped,
                        shutdown,
                    )
                    .await?;
                if let Some(close) = refused {
                    self.close(close, *in_flight).await;
                    return Ok(None);
                }
                return Ok(Some(status));
            }
        };
        names.send(judged.sent);
        wire::write_frames(self.server.stream(), &judged.frames).await?;
        let (succeeded, new_status) = if judged.synced {
            match self.relay_until_ready(names, stopped).await? {
                Relayed::Ready(succeeded, status) => {
                    *in_flight = false;
                    (succeeded, status)
                }
                Relayed::Stopped { why, client_whole } => {
                    admitted.finish(false);
                    self.stop_unit(why, client_whole).await;
                    return Ok(None);
                }
                Relayed::Unread { why, succeeded } => {
                    // The server ran the unit whole, so it is recorded as
                    // it ended. There is nothing to cancel. Both ends are
                    // closed next, and the server then ends a transaction
                    // left open.
                    admitted.finish(succeeded);
                    warn!(
                        connection_id = %self.gate.login.connection_id,
                        reason = ?why,
                        "database connection closed: its session stopped while the client was not reading"
                    );
                    return Ok(None);
                }
            }
        } else {
            // Flush-driven pipelines get their answers without a Sync; the
            // session loop relays them as they come, and stops the
            // statement if the session stops first.
            *in_flight = true;
            (true, status)
        };
        admitted.finish(succeeded);
        Ok(Some(new_status))
    }

    /// Stop the unit that is running, because its agent session stopped:
    /// cancel it on the server, tell the client why when it can still be
    /// told, and leave both ends to be closed. Each step is best effort and
    /// bounded: a peer that does not answer is not waited for.
    async fn stop_unit(&mut self, why: login::Stopped, client_whole: bool) {
        let login = self.gate.login;
        self.cancel_statement().await;
        if client_whole {
            let error = wire::error_response(
                "FATAL",
                "28000",
                &LoginError::Stopped(why).to_string(),
                None,
            );
            let _ = tokio::time::timeout(
                STOP_WAIT,
                wire::write_frames(self.client.stream(), [&error]),
            )
            .await;
        }
        warn!(
            connection_id = %login.connection_id,
            reason = ?why,
            "database statement stopped: its session stopped"
        );
    }

    /// Send `frames` to the client, unless the agent session stops while
    /// the client is not taking them. Then the client may hold half a
    /// message, and can be told nothing more.
    async fn send_to_client(
        &mut self,
        frames: &[Frame],
        stopped: &mut Stopping,
    ) -> Result<Option<login::Stopped>> {
        tokio::select! {
            biased;
            sent = wire::write_frames(self.client.stream(), frames) => {
                sent?;
                Ok(None)
            }
            why = stopped.as_mut() => Ok(Some(why)),
        }
    }

    /// Answer a unit that is not sent: its error, then (when the client is
    /// waiting for one) the unchanged transaction status. Inside a
    /// transaction the server would have aborted it; the gateway leaves the
    /// server's state as it was, so the client's next statement runs
    /// normally.
    async fn refuse(
        &mut self,
        synced: bool,
        status: TxStatus,
        sqlstate: &str,
        message: &str,
        stopped: &mut Stopping,
        shutdown: &mut shutdown::Signal,
    ) -> Result<Option<Close>> {
        let error = wire::error_response("ERROR", sqlstate, message, None);
        let ready = wire::ready_for_query(status);
        // A write that did not end may have left the client half a message.
        let half = |why| Close {
            why,
            client_whole: false,
        };
        if synced {
            let sent = self
                .send_between_units(&[error, ready], stopped, shutdown)
                .await?;
            return Ok(sent.map(half));
        }
        if let Some(why) = self.send_between_units(&[error], stopped, shutdown).await? {
            return Ok(Some(half(why)));
        }
        // The client sent no Sync yet: discard until it does, as the
        // server would after an error.
        if let Some(why) = self.discard_until_sync(stopped, shutdown).await? {
            return Ok(Some(Close {
                why,
                client_whole: true,
            }));
        }
        let sent = self.send_between_units(&[ready], stopped, shutdown).await?;
        Ok(sent.map(half))
    }

    /// Send `frames` to the client when no unit runs, unless the client is
    /// not taking them and the connection has a reason to close: its agent
    /// session stopped, the gateway restarts, or the write waited the idle
    /// limit. Then the client may hold half a message, and can be told
    /// nothing more.
    async fn send_between_units(
        &mut self,
        frames: &[Frame],
        stopped: &mut Stopping,
        shutdown: &mut shutdown::Signal,
    ) -> Result<Option<Closing>> {
        tokio::select! {
            biased;
            sent = wire::write_frames(self.client.stream(), frames) => {
                sent?;
                Ok(None)
            }
            why = stopped.as_mut() => Ok(Some(Closing::Stopped(why))),
            () = shutdown.wait() => Ok(Some(Closing::Restart)),
            () = tokio::time::sleep(IDLE) => Ok(Some(Closing::Idle)),
        }
    }

    /// Cancel what this connection's backend is running. Best effort and
    /// bounded: a server that does not answer is not waited for.
    async fn cancel_statement(&mut self) {
        let login = self.gate.login;
        let cancelled = tokio::time::timeout(
            STOP_WAIT,
            cancel::cancel_backend(&login.target, &self.cancel_key),
        )
        .await;
        match cancelled {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                warn!(connection_id = %login.connection_id, %error, "the cancel of a stopped session's statement did not reach the server");
            }
            Err(_waited) => {
                warn!(connection_id = %login.connection_id, "the cancel of a stopped session's statement took too long");
            }
        }
    }

    /// Close a connection the gateway ends: tell the client why when it
    /// can still be told, and end the server's side. `in_flight` says a
    /// Flush-ended unit may still be running: closing the connection does
    /// not stop it on the server, so a stopped session's is cancelled.
    async fn close(&mut self, close: Close, in_flight: bool) {
        if in_flight && matches!(close.why, Closing::Stopped(_)) {
            self.cancel_statement().await;
            warn!(
                connection_id = %self.gate.login.connection_id,
                "database statement stopped: its session stopped"
            );
        }
        let (sqlstate, message) = close.why.goodbye();
        if close.client_whole {
            self.say_goodbye(sqlstate, &message).await;
        } else {
            warn!(
                connection_id = %self.gate.login.connection_id,
                sqlstate,
                "database connection closed while the client was not reading"
            );
            goodbye(self.client.stream(), self.server.stream(), None).await;
        }
    }

    /// Relay the server's answers to the client until `ReadyForQuery`,
    /// keeping `names` in step with what the server confirms, or until the
    /// agent session stops. A statement can run for hours and send rows
    /// without end, so the session is asked about at every message.
    async fn relay_until_ready(
        &mut self,
        names: &mut Names,
        stopped: &mut Stopping,
    ) -> Result<Relayed> {
        let mut succeeded = true;
        let mut batch: Vec<Frame> = Vec::new();
        loop {
            // The session first: a server that always has a row ready would
            // otherwise never let the watch be heard. A read that is
            // dropped here loses nothing: the readers keep a frame whole.
            let frame = tokio::select! {
                biased;
                why = stopped.as_mut() => {
                    return Ok(Relayed::Stopped { why, client_whole: true });
                }
                frame = self.server.next() => {
                    frame?.context("the database server closed the connection")?
                }
            };
            let tag = frame.tag();
            names.observe(tag, &frame.body());
            match tag {
                b'E' => succeeded = false,
                // CopyInResponse: the client sends data next. Relay what is
                // pending, then the client's copy stream.
                b'G' => {
                    batch.push(frame);
                    let pending: Vec<Frame> = std::mem::take(&mut batch);
                    if let Some(why) = self.send_to_client(&pending, stopped).await? {
                        return Ok(Relayed::Stopped {
                            why,
                            client_whole: false,
                        });
                    }
                    if let Some(why) = self.relay_copy_in(stopped).await? {
                        return Ok(Relayed::Stopped {
                            why,
                            client_whole: true,
                        });
                    }
                    continue;
                }
                b'Z' => {
                    let status = frame
                        .body()
                        .first()
                        .copied()
                        .and_then(TxStatus::from_byte)
                        .context("ReadyForQuery without a status")?;
                    batch.push(frame);
                    // The unit is done on the server: its last answers are
                    // sent whatever the session is now, and the wait
                    // between units finds a stopped session next. But a
                    // client that is not reading is not waited for once
                    // the session stopped: it would hold the connection,
                    // its backend and an open transaction's locks.
                    if let Some(why) = self.send_to_client(&batch, stopped).await? {
                        return Ok(Relayed::Unread { why, succeeded });
                    }
                    return Ok(Relayed::Ready(succeeded, status));
                }
                _ => {}
            }
            batch.push(frame);
            // Stream large results instead of holding them.
            if batch.len() >= 256 || !self.server.has_frame() {
                let pending: Vec<Frame> = std::mem::take(&mut batch);
                if let Some(why) = self.send_to_client(&pending, stopped).await? {
                    return Ok(Relayed::Stopped {
                        why,
                        client_whole: false,
                    });
                }
            }
        }
    }

    /// Relay `CopyData` from the client until `CopyDone` or `CopyFail`, or
    /// until the agent session stops, which is then returned. Nothing is
    /// written to the client here, so it can still be told why.
    async fn relay_copy_in(&mut self, stopped: &mut Stopping) -> Result<Option<login::Stopped>> {
        loop {
            let frame = tokio::select! {
                biased;
                why = stopped.as_mut() => return Ok(Some(why)),
                frame = self.client.next() => {
                    frame?.context("the client closed the connection during COPY")?
                }
            };
            let tag = frame.tag();
            match tag {
                b'd' | b'c' | b'f' | b'H' | b'S' => {
                    tokio::select! {
                        biased;
                        sent = wire::write_frames(self.server.stream(), [&frame]) => sent?,
                        why = stopped.as_mut() => return Ok(Some(why)),
                    }
                }
                _ => bail!("unexpected message {:?} during COPY", char::from(tag)),
            }
            if matches!(tag, b'c' | b'f') {
                return Ok(None);
            }
        }
    }

    /// After an error in an extended-protocol unit with no `Sync` yet, read
    /// and drop the client's messages up to its `Sync`. A client that never
    /// sends one is not waited for without end: the reason to close the
    /// connection is returned instead, as between units.
    async fn discard_until_sync(
        &mut self,
        stopped: &mut Stopping,
        shutdown: &mut shutdown::Signal,
    ) -> Result<Option<Closing>> {
        loop {
            let frame = tokio::select! {
                frame = self.client.next() => {
                    frame?.context("the client closed the connection")?
                }
                why = stopped.as_mut() => return Ok(Some(Closing::Stopped(why))),
                () = shutdown.wait() => return Ok(Some(Closing::Restart)),
                () = tokio::time::sleep(IDLE) => return Ok(Some(Closing::Idle)),
            };
            if frame.tag() == b'S' {
                return Ok(None);
            }
        }
    }

    /// Tell the client why the session ends, then close it.
    async fn say_goodbye(&mut self, sqlstate: &str, message: &str) {
        let error = wire::error_response("FATAL", sqlstate, message, None);
        goodbye(self.client.stream(), self.server.stream(), Some(&error)).await;
    }
}

/// The last words of a connection the gateway ends: `error` to the client
/// when there is one, and `Terminate` to the server so it ends cleanly.
/// Each is bounded, and neither waits for the other: a client that is not
/// reading does not keep the server's side open.
async fn goodbye<C, S>(client: &mut C, server: &mut S, error: Option<&Frame>)
where
    C: AsyncWrite + Unpin,
    S: AsyncWrite + Unpin,
{
    let terminate = Frame::new(b'X', &[]);
    let tell = async {
        if let Some(error) = error {
            let _ = tokio::time::timeout(STOP_WAIT, wire::write_frames(client, [error])).await;
        }
    };
    let end = async {
        let _ = tokio::time::timeout(STOP_WAIT, wire::write_frames(server, [&terminate])).await;
    };
    tokio::join!(tell, end);
}

/// The messages of the unit being read: a simple `Query`, a `Terminate`, or
/// extended-protocol messages up to `Sync` (or a `Flush` that asks for
/// answers before it). Bounded in messages and in bytes, so one session cannot
/// make the gateway hold an unbounded batch.
#[derive(Default)]
struct UnitBuffer {
    frames: Vec<Frame>,
    bytes: usize,
}

impl UnitBuffer {
    fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }

    /// Add one message; `true` once the unit is complete.
    fn push(&mut self, frame: Frame) -> Result<bool> {
        let tag = frame.tag();
        self.bytes += frame.as_bytes().len();
        self.frames.push(frame);
        if self.frames.len() > MAX_UNIT_MESSAGES || self.bytes > MAX_UNIT_BYTES {
            bail!("a unit of more than {MAX_UNIT_MESSAGES} messages or {MAX_UNIT_BYTES} bytes before its Sync");
        }
        Ok(match tag {
            b'Q' | b'X' | b'F' => self.frames.len() == 1,
            b'S' | b'H' => true,
            _ => false,
        })
    }

    fn take(&mut self) -> Vec<Frame> {
        self.bytes = 0;
        std::mem::take(&mut self.frames)
    }
}

/// Classify every message of a unit (in the parse pool), against the
/// session's prepared statements.
async fn judge(parse_pool: &ParsePool, frames: Vec<Frame>, names: &Names) -> Judged {
    let mut draft = Draft::new(names);
    let mut classified = Classified::Housekeeping;
    let mut audit = String::new();
    let mut synced = false;
    let alone = frames.len() == 1;
    for frame in &frames {
        let verdict = match frame.tag() {
            // A simple query inside an extended batch answers with its own
            // ReadyForQuery mid-unit; no driver sends one.
            b'Q' if !alone => Classified::Forbidden(reason::UNCHECKABLE),
            b'Q' => match cstr(frame) {
                Ok(sql) => {
                    synced = true;
                    let analysis = analyze(parse_pool, sql).await;
                    add_audit(&mut audit, &analysis.audit);
                    sql_effects(analysis, &mut draft)
                }
                Err(_) => Classified::Forbidden(reason::UNCHECKABLE),
            },
            b'P' => match parse_message(frame) {
                Ok((name, sql)) => parse(parse_pool, &name, sql, &mut draft).await,
                Err(_) => Classified::Forbidden(reason::UNCHECKABLE),
            },
            b'B' => match bind_message(frame) {
                Ok((portal, statement)) => {
                    let (verdict, statement_audit) = draft.bind(&portal, &statement);
                    add_audit(&mut audit, &statement_audit);
                    verdict
                }
                Err(_) => Classified::Forbidden(reason::UNCHECKABLE),
            },
            b'E' => match name_message(frame) {
                Ok(portal) => draft.execute(&portal),
                Err(_) => Classified::Forbidden(reason::UNCHECKABLE),
            },
            b'C' => match close_message(frame) {
                Ok((b'S', name)) => {
                    draft.deallocate(&name, Via::Message);
                    Classified::Housekeeping
                }
                Ok((b'P', _)) => {
                    draft.close_portal();
                    Classified::Housekeeping
                }
                _ => Classified::Forbidden(reason::UNCHECKABLE),
            },
            b'S' => {
                synced = true;
                Classified::Housekeeping
            }
            b'D' | b'H' => Classified::Housekeeping,
            b'F' => Classified::Forbidden(reason::FUNCTION_CALL),
            _ => Classified::Forbidden(reason::UNCHECKABLE),
        };
        classified = classified.combine(verdict);
    }
    Judged {
        frames,
        classified,
        audit,
        sent: draft.finish(),
        synced,
    }
}

async fn analyze(parse_pool: &ParsePool, sql: String) -> Analysis {
    let bytes = sql.len();
    parse_pool
        .run(bytes, move || classify::analyze(&sql))
        .await
        .unwrap_or_else(|| Analysis {
            classified: Classified::Forbidden(reason::UNCHECKABLE),
            audit: String::new(),
            effects: Vec::new(),
        })
}

/// A `Parse`: remember what the statement runs. Preparing runs nothing, so
/// it is refused only when the statement is refused outright.
async fn parse(
    parse_pool: &ParsePool,
    name: &[u8],
    sql: String,
    draft: &mut Draft<'_>,
) -> Classified {
    let analysis = analyze(parse_pool, sql).await;
    let mut classified = analysis.classified;
    let mut executes = None;
    for effect in analysis.effects {
        match effect {
            // Looked up each time the statement runs.
            Effect::Execute { name } if executes.is_none() => {
                executes = Some(names::key(name.as_bytes()));
            }
            // Prepares or drops statements when it runs, which nothing
            // names until then, so the gateway could not follow it.
            _ => classified = classified.combine(Classified::Forbidden(reason::UNCHECKABLE)),
        }
    }
    let verdict = match &classified {
        refused @ (Classified::Forbidden(_) | Classified::Unparseable(_)) => refused.clone(),
        _ => Classified::Housekeeping,
    };
    let prepared = Prepared {
        classified,
        audit: analysis.audit,
        executes,
    };
    match draft.prepare(name, prepared, Via::Message) {
        Ok(()) => verdict,
        Err(why) => Classified::Forbidden(why),
    }
}

/// The verdict for one SQL text, recording in `draft` what it does to the
/// server's prepared statements: an `EXECUTE` adds what its statement runs.
fn sql_effects(analysis: Analysis, draft: &mut Draft<'_>) -> Classified {
    let mut verdict = analysis.classified;
    for effect in analysis.effects {
        let effect_verdict = match effect {
            Effect::Prepare { name, runs, audit } => {
                match draft.prepare(name.as_bytes(), Prepared::new(runs, audit), Via::Sql) {
                    Ok(()) => Classified::Housekeeping,
                    Err(why) => Classified::Forbidden(why),
                }
            }
            Effect::Execute { name } => draft.runs_statement(name.as_bytes()),
            Effect::Deallocate { name } => {
                draft.deallocate(name.as_bytes(), Via::Sql);
                Classified::Housekeeping
            }
            Effect::DeallocateAll => {
                draft.deallocate_all();
                Classified::Housekeeping
            }
        };
        verdict = verdict.combine(effect_verdict);
    }
    verdict
}

fn add_audit(audit: &mut String, more: &str) {
    if more.is_empty() || audit.len() > classify::MAX_AUDIT_CHARS * 4 {
        return;
    }
    if !audit.is_empty() {
        audit.push_str("; ");
    }
    audit.push_str(more);
}

/// The SQL text of a `Query`.
fn cstr(frame: &Frame) -> std::io::Result<String> {
    Reader::new(frame.body()).cstr()
}

/// The portal name an `Execute` starts with. Names are raw bytes: the server
/// keys them by bytes, whatever their encoding.
fn name_message(frame: &Frame) -> std::io::Result<Vec<u8>> {
    Reader::new(frame.body()).name()
}

/// A `Parse`'s statement name and SQL text.
fn parse_message(frame: &Frame) -> std::io::Result<(Vec<u8>, String)> {
    let mut body = Reader::new(frame.body());
    Ok((body.name()?, body.cstr()?))
}

/// A `Bind`'s portal and statement names.
fn bind_message(frame: &Frame) -> std::io::Result<(Vec<u8>, Vec<u8>)> {
    let mut body = Reader::new(frame.body());
    Ok((body.name()?, body.name()?))
}

/// A `Close`'s kind (`S` statement, `P` portal) and name.
fn close_message(frame: &Frame) -> std::io::Result<(u8, Vec<u8>)> {
    let mut body = Reader::new(frame.body());
    Ok((body.u8()?, body.name()?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use dbproxy::statement::StatementClass::{Read, Schema, Write};
    use tokio::io::AsyncReadExt;

    /// A client that is not reading does not hold the goodbye:
    /// the server is told to end at once, and the whole takes no longer
    /// than the limit.
    #[tokio::test(start_paused = true)]
    async fn a_goodbye_does_not_wait_for_a_client_that_is_not_reading() {
        // Room for 8 bytes, and nobody reads the other end: the FATAL
        // never fits.
        let (mut client, _unread) = tokio::io::duplex(8);
        let (mut server, mut server_end) = tokio::io::duplex(64);
        let error = wire::error_response("FATAL", "28000", "the session ended", None);
        let started = tokio::time::Instant::now();

        let told = async {
            let mut terminate = [0u8; 5];
            tokio::time::timeout(
                Duration::from_secs(1),
                server_end.read_exact(&mut terminate),
            )
            .await
            .expect("the server's Terminate waited behind the client's write")
            .expect("the server's side was closed with no Terminate");
            terminate
        };
        let (terminate, ()) = tokio::join!(told, goodbye(&mut client, &mut server, Some(&error)));

        assert_eq!(terminate, [b'X', 0, 0, 0, 4]);
        assert_eq!(started.elapsed(), STOP_WAIT);
    }

    /// A client that reads is told why, and nothing waits.
    #[tokio::test(start_paused = true)]
    async fn a_goodbye_tells_a_client_that_reads() {
        let (mut client, mut client_end) = tokio::io::duplex(1024);
        let (mut server, mut server_end) = tokio::io::duplex(64);
        let error = wire::error_response("FATAL", "28000", "the session ended", None);
        let started = tokio::time::Instant::now();

        goodbye(&mut client, &mut server, Some(&error)).await;
        drop(client);
        drop(server);

        let mut got = Vec::new();
        client_end.read_to_end(&mut got).await.unwrap();
        assert_eq!(got, error.as_bytes());
        let mut terminate = Vec::new();
        server_end.read_to_end(&mut terminate).await.unwrap();
        assert_eq!(terminate, [b'X', 0, 0, 0, 4]);
        assert_eq!(started.elapsed(), Duration::ZERO);
    }

    /// What a session borrows, for a session built by hand.
    struct World {
        policy_engine: PolicyEngine,
        cache: std::sync::Arc<dyn cache::CacheStore>,
        approvals: std::sync::Arc<dyn approval::ApprovalStore>,
        parse_pool: ParsePool,
        login: login::Login,
    }

    impl World {
        fn new() -> Self {
            Self {
                policy_engine: PolicyEngine::test_stub(),
                cache: cache::in_memory(),
                approvals: approval::in_memory(),
                parse_pool: ParsePool::new().unwrap(),
                // No session ids: nothing watches for a stopped session, so
                // only the arm under test can end a wait.
                login: login::Login {
                    proxy_ctx: context::ProxyContext {
                        workspace_id: None,
                        organization_id: None,
                        session_id: None,
                        session_name: None,
                        session_token: "oc_agent_test".to_string(),
                        unclaimed_until_ms: None,
                    },
                    connection_id: "conn_test".to_string(),
                    account_version: 0,
                    connection_label: None,
                    policy_host: "conn_test.postgres.test".to_string(),
                    resolved: Default::default(),
                    target: dbproxy::target::DbTarget {
                        host: "127.0.0.1".to_string(),
                        port: 5432,
                        database: "db".to_string(),
                        username: "user".to_string(),
                        password: "made-up".to_string(),
                        tls: dbproxy::target::TlsMode::Disable,
                        ca_certificate: None,
                    },
                },
            }
        }

        fn session(&self, wires: Wires) -> (Session<'_>, Far) {
            let session = Session {
                gate: Gate {
                    engine: &ENGINE,
                    login: &self.login,
                    resolved: self.login.resolved.clone(),
                    cache: self.cache.as_ref(),
                    approvals: &self.approvals,
                    pool: &self.policy_engine.pool,
                    policy_engine: &self.policy_engine,
                },
                policy_engine: &self.policy_engine,
                parse_pool: &self.parse_pool,
                client: FrameReader::new(wires.client),
                server: FrameReader::new(ServerStream::Plain(wires.server)),
                cancel_key: CancelKey {
                    process_id: 1,
                    secret: Vec::new(),
                },
            };
            (session, wires.far)
        }
    }

    /// The far ends of a session's two streams: the agent and the database.
    struct Far {
        agent: tokio_rustls::client::TlsStream<tokio::net::TcpStream>,
        database: tokio::net::TcpStream,
    }

    /// A session's two streams, with their far ends.
    struct Wires {
        client: ClientStream,
        server: tokio::net::TcpStream,
        far: Far,
    }

    async fn tcp_pair() -> (tokio::net::TcpStream, tokio::net::TcpStream) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (near, far) = tokio::join!(listener.accept(), tokio::net::TcpStream::connect(address));
        (near.unwrap().0, far.unwrap())
    }

    /// The buffer size asked for at each end of a narrow pair, in bytes.
    const NARROW: u32 = 4096;

    /// A loopback pair asked for small buffers: the near end's for
    /// sending, the far end's for receiving, so a far end that is not
    /// reading blocks the near end's write early. A kernel takes more
    /// than it is asked: macOS held about 320,000 bytes here. So a case
    /// sends [`notifications`], many times that, and fails when all of it
    /// was taken.
    async fn narrow_tcp_pair() -> (tokio::net::TcpStream, tokio::net::TcpStream) {
        use tokio::net::TcpSocket;

        let listening = TcpSocket::new_v4().unwrap();
        // An accepted socket takes its listener's size.
        listening.set_send_buffer_size(NARROW).unwrap();
        listening.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let listener = listening.listen(1).unwrap();
        let far = TcpSocket::new_v4().unwrap();
        far.set_recv_buffer_size(NARROW).unwrap();
        let (near, far) = tokio::join!(
            listener.accept(),
            far.connect(listener.local_addr().unwrap())
        );
        (near.unwrap().0, far.unwrap())
    }

    /// Real loopback sockets, the agent's inside TLS as a session's is.
    /// Made before the clock is paused, so the handshake is not raced by it.
    async fn wires() -> Wires {
        wires_over(tcp_pair().await).await
    }

    /// The same, with a narrow pair between the gateway and the agent.
    async fn narrow_wires() -> Wires {
        wires_over(narrow_tcp_pair().await).await
    }

    /// A session's streams, the agent's over `to_agent`.
    async fn wires_over(to_agent: (tokio::net::TcpStream, tokio::net::TcpStream)) -> Wires {
        use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
        use std::sync::Arc;

        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let key = rcgen::KeyPair::generate().unwrap();
        let certificate = rcgen::CertificateParams::new(vec!["localhost".to_string()])
            .unwrap()
            .self_signed(&key)
            .unwrap()
            .der()
            .clone();
        let accept = rustls::ServerConfig::builder_with_provider(Arc::clone(&provider))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![certificate.clone()],
                PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.serialize_der())),
            )
            .unwrap();
        let mut roots = rustls::RootCertStore::empty();
        roots.add(certificate).unwrap();
        let connect = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();

        let (near, far) = to_agent;
        let (client, agent) = tokio::join!(
            tokio_rustls::TlsAcceptor::from(Arc::new(accept)).accept(near),
            tokio_rustls::TlsConnector::from(Arc::new(connect))
                .connect(ServerName::try_from("localhost").unwrap(), far),
        );
        let (server, database) = tcp_pair().await;
        Wires {
            client: client.unwrap(),
            server,
            far: Far {
                agent: agent.unwrap(),
                database,
            },
        }
    }

    /// Everything a peer is sent until its stream ends, however it ends.
    async fn sent_to<R: tokio::io::AsyncRead + Unpin>(mut peer: R) -> Vec<u8> {
        let mut got = Vec::new();
        let _ = peer.read_to_end(&mut got).await;
        got
    }

    /// What a server says between statements, far more of it than a narrow
    /// pair holds: 1024 notifications of the largest payload the server
    /// sends (8000 bytes), about 8 MB.
    fn notifications() -> Vec<Frame> {
        vec![Frame::new(b'A', &[0u8; 8000]); 1024]
    }

    /// A message too large for a client that is not reading to take.
    fn more_than_a_socket_holds() -> Frame {
        Frame::new(b'D', &vec![0u8; 32 << 20])
    }

    /// No wait may outlast this: a wait whose arm is gone fails here
    /// instead of hanging.
    const NO_LONGER: Duration = Duration::from_secs(2 * IDLE.as_secs());

    /// The wait since `started` took `limit`. The clock is paused after
    /// real sockets were made, so a timer wakes up to a millisecond late.
    fn assert_waited(started: tokio::time::Instant, limit: Duration) {
        let waited = started.elapsed();
        assert!(
            waited >= limit && waited < limit + Duration::from_millis(2),
            "waited {waited:?}, not {limit:?}"
        );
    }

    fn never_stopped() -> Stopping {
        Box::pin(std::future::pending())
    }

    /// The main wait's idle arm: a session nobody speaks on is
    /// closed after the idle limit, the client told why and the server
    /// told to end.
    #[tokio::test]
    async fn a_quiet_session_is_closed_as_idle() {
        let world = World::new();
        let (session, far) = world.session(wires().await);
        tokio::time::pause();
        let started = tokio::time::Instant::now();

        // The wait is measured when `run` returns: reading the far ends
        // after it waits on real sockets, and the paused clock moves on.
        let run = async {
            let ran = tokio::time::timeout(NO_LONGER, session.run())
                .await
                .expect("a quiet session was never closed");
            assert_waited(started, IDLE);
            ran
        };
        let (ran, told, ended) = tokio::join!(run, sent_to(far.agent), sent_to(far.database));

        ran.unwrap();
        let (sqlstate, message) = Closing::Idle.goodbye();
        let fatal = wire::error_response("FATAL", sqlstate, &message, None);
        assert_eq!(told, fatal.as_bytes());
        assert_eq!(ended, [b'X', 0, 0, 0, 4]);
    }

    /// `send_between_units`, the idle arm: a write the client does
    /// not take ends after the idle limit.
    #[tokio::test]
    async fn a_write_between_units_the_client_does_not_take_ends_as_idle() {
        let world = World::new();
        let (mut session, _unread) = world.session(wires().await);
        let (mut signal, _fire) = shutdown::test_signal();
        let mut stopped = never_stopped();
        let frame = more_than_a_socket_holds();
        tokio::time::pause();
        let started = tokio::time::Instant::now();

        let why = tokio::time::timeout(
            NO_LONGER,
            session.send_between_units(std::slice::from_ref(&frame), &mut stopped, &mut signal),
        )
        .await
        .expect("a write the client does not take never ended")
        .unwrap();

        assert!(matches!(why, Some(Closing::Idle)));
        assert_waited(started, IDLE);
    }

    /// `send_between_units`, the restart arm: a write the client
    /// does not take ends when the gateway restarts, at once.
    #[tokio::test]
    async fn a_write_between_units_the_client_does_not_take_ends_at_a_restart() {
        let world = World::new();
        let (mut session, _unread) = world.session(wires().await);
        let (mut signal, fire) = shutdown::test_signal();
        let mut stopped = never_stopped();
        let frame = more_than_a_socket_holds();
        tokio::time::pause();
        let started = tokio::time::Instant::now();

        let restart = async {
            tokio::task::yield_now().await;
            fire();
        };
        let (why, ()) = tokio::join!(
            tokio::time::timeout(
                NO_LONGER,
                session.send_between_units(std::slice::from_ref(&frame), &mut stopped, &mut signal),
            ),
            restart,
        );

        let why = why.expect("the write never ended").unwrap();
        assert!(matches!(why, Some(Closing::Restart)));
        assert_waited(started, Duration::ZERO);
    }

    /// GR-50b. `send_between_units`, the session's watch: what the server
    /// says between statements (notifications, here) to a client that is
    /// not reading does not hold the connection past its agent session.
    /// The write is blocked, the session stops, and the wait ends at once
    /// with why.
    #[tokio::test]
    async fn a_write_between_units_the_client_does_not_take_ends_when_its_session_stops() {
        let world = World::new();
        let (mut session, _unread) = world.session(narrow_wires().await);
        let (mut signal, _fire) = shutdown::test_signal();
        let (stop, stopping) = tokio::sync::oneshot::channel();
        let mut stopped: Stopping = Box::pin(async move { stopping.await.unwrap() });
        let frames = notifications();
        tokio::time::pause();
        let started = tokio::time::Instant::now();

        let stops = async {
            tokio::task::yield_now().await;
            stop.send(login::Stopped::Over).unwrap();
        };
        let (why, ()) = tokio::join!(
            tokio::time::timeout(
                NO_LONGER,
                session.send_between_units(&frames, &mut stopped, &mut signal),
            ),
            stops,
        );

        let why = why.expect("the write never ended").unwrap();
        assert!(
            matches!(why, Some(Closing::Stopped(login::Stopped::Over))),
            "the write {}",
            match why {
                None => "was taken whole: the client's side was not blocked",
                Some(Closing::Idle) => "ended as idle",
                Some(Closing::Restart) => "ended as a restart",
                Some(Closing::Stopped(_)) => "ended with another reason",
            }
        );
        assert_waited(started, Duration::ZERO);
    }

    /// The main wait's own call. The server speaks between
    /// statements (notifications) to a client that is not reading, and the
    /// agent session stops: the whole session ends at once, the server is
    /// told to end, and the client is told nothing more, since it holds
    /// half a message. This is the main wait handing what the server says
    /// to `send_between_units`: with a plain write there, the session
    /// would wait on the client without end.
    ///
    /// On the real clock. With real sockets and a paused clock, the clock
    /// jumps to the next timer whenever nothing is ready, and the main
    /// wait always has its idle timer: the session could close as idle
    /// before the notifications arrive. On the real clock the idle limit
    /// is ten minutes, so it cannot end the session in this case's
    /// seconds. The watch fires only after the write to the agent has
    /// stood still, so it is heard inside that write and nowhere else.
    #[tokio::test]
    async fn a_session_whose_client_does_not_take_the_servers_words_ends_when_it_stops() {
        let world = World::new();
        let (session, far) = world.session(narrow_wires().await);
        let (stop, stopping) = tokio::sync::oneshot::channel();
        let stopped: Stopping = Box::pin(async move { stopping.await.unwrap() });
        let Far { agent, database } = far;
        let (mut from_gateway, mut to_gateway) = database.into_split();

        // The database speaks. Its write may never end, as the gateway
        // stops reading it.
        let speaking = tokio::spawn(async move {
            let _ = wire::write_frames(&mut to_gateway, &notifications()).await;
        });

        let stops = async {
            // Wait until the gateway has sent the agent something and then
            // nothing more for a while: its write to the agent is blocked.
            let socket = agent.get_ref().0;
            let mut seen = vec![0u8; 16 << 20];
            let mut held = 0;
            let mut still = 0;
            while still < 10 {
                let now = tokio::time::timeout(Duration::from_secs(5), socket.peek(&mut seen))
                    .await
                    .expect("the gateway sent the agent nothing")
                    .unwrap();
                still = if now == held { still + 1 } else { 0 };
                held = now;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let fired = tokio::time::Instant::now();
            stop.send(login::Stopped::Over).unwrap();
            fired
        };
        let run = async {
            let ran = session.run_with(stopped).await;
            (ran, tokio::time::Instant::now())
        };
        let ((ran, returned), fired) =
            tokio::time::timeout(Duration::from_secs(15), async { tokio::join!(run, stops) })
                .await
                .expect("the session did not end when its agent session stopped");

        ran.unwrap();
        let took = returned.saturating_duration_since(fired);
        assert!(
            took < Duration::from_secs(3),
            "the session ended {took:?} after it stopped"
        );
        let mut terminate = [0u8; 5];
        tokio::time::timeout(
            Duration::from_secs(1),
            from_gateway.read_exact(&mut terminate),
        )
        .await
        .expect("the server was not told to end")
        .unwrap();
        assert_eq!(terminate, [b'X', 0, 0, 0, 4]);
        // The stop was heard while a message was half sent, so the client
        // was told no reason after it.
        let told = sent_to(agent).await;
        assert!(!told.is_empty());
        assert!(!told.windows(5).any(|bytes| bytes == b"FATAL"));
        speaking.abort();
    }

    /// `discard_until_sync`, the idle arm: a client that never
    /// sends its `Sync` is not waited for longer than the idle limit.
    #[tokio::test]
    async fn a_client_that_never_sends_its_sync_ends_as_idle() {
        let world = World::new();
        let (mut session, _quiet) = world.session(wires().await);
        let (mut signal, _fire) = shutdown::test_signal();
        let mut stopped = never_stopped();
        tokio::time::pause();
        let started = tokio::time::Instant::now();

        let why = tokio::time::timeout(
            NO_LONGER,
            session.discard_until_sync(&mut stopped, &mut signal),
        )
        .await
        .expect("the wait for a Sync never ended")
        .unwrap();

        assert!(matches!(why, Some(Closing::Idle)));
        assert_waited(started, IDLE);
    }

    /// `discard_until_sync`, the restart arm: the wait for a
    /// `Sync` ends when the gateway restarts, at once.
    #[tokio::test]
    async fn a_client_that_never_sends_its_sync_ends_at_a_restart() {
        let world = World::new();
        let (mut session, _quiet) = world.session(wires().await);
        let (mut signal, fire) = shutdown::test_signal();
        let mut stopped = never_stopped();
        tokio::time::pause();
        let started = tokio::time::Instant::now();

        let restart = async {
            tokio::task::yield_now().await;
            fire();
        };
        let (why, ()) = tokio::join!(
            tokio::time::timeout(
                NO_LONGER,
                session.discard_until_sync(&mut stopped, &mut signal),
            ),
            restart,
        );

        let why = why.expect("the wait for a Sync never ended").unwrap();
        assert!(matches!(why, Some(Closing::Restart)));
        assert_waited(started, Duration::ZERO);
    }

    fn query(sql: &str) -> Frame {
        wire::query(sql)
    }

    fn parse_frame(name: &str, sql: &str) -> Frame {
        let mut body = Vec::new();
        for part in [name, sql] {
            body.extend_from_slice(part.as_bytes());
            body.push(0);
        }
        body.extend_from_slice(&[0, 0]);
        Frame::new(b'P', &body)
    }

    fn bind_frame(portal: &str, statement: &str) -> Frame {
        let mut body = Vec::new();
        for part in [portal, statement] {
            body.extend_from_slice(part.as_bytes());
            body.push(0);
        }
        body.extend_from_slice(&[0, 0, 0, 0, 0, 0]);
        Frame::new(b'B', &body)
    }

    fn execute_frame(portal: &str) -> Frame {
        let mut body = portal.as_bytes().to_vec();
        body.extend_from_slice(&[0, 0, 0, 0, 0]);
        Frame::new(b'E', &body)
    }

    fn sync() -> Frame {
        Frame::new(b'S', &[])
    }

    /// Judge `frames` as one unit, send it, and have the server answer
    /// every change in it.
    async fn run(pool: &ParsePool, names: &mut Names, frames: Vec<Frame>) -> Classified {
        let judged = judge(pool, frames, names).await;
        names.send(judged.sent);
        for (tag, body) in [
            (b'1', &b""[..]),
            (b'C', b"PREPARE\0"),
            (b'C', b"DEALLOCATE\0"),
        ]
        .repeat(4)
        {
            names.observe(tag, body);
        }
        names.observe(b'Z', b"T");
        judged.classified
    }

    #[tokio::test]
    async fn executes_are_judged_by_what_they_run() {
        let pool = ParsePool::new().unwrap();
        let mut names = Names::default();
        run(
            &pool,
            &mut names,
            vec![query("PREPARE del AS DELETE FROM t")],
        )
        .await;
        assert_eq!(
            run(&pool, &mut names, vec![query("EXECUTE del")]).await,
            Classified::Judged(Write)
        );
        run(&pool, &mut names, vec![query("PREPARE sel AS SELECT 1")]).await;
        assert_eq!(
            run(&pool, &mut names, vec![query("EXECUTE sel")]).await,
            Classified::Judged(Read)
        );
        assert_eq!(
            run(
                &pool,
                &mut names,
                vec![query("PREPARE x AS SELECT 1; DEALLOCATE x; EXECUTE x")]
            )
            .await,
            Classified::Judged(Write),
            "a deallocated name is no longer trusted"
        );
        assert_eq!(
            run(&pool, &mut names, vec![query("EXECUTE never_seen")]).await,
            Classified::Judged(Write),
            "a statement prepared out of view is at least a write"
        );
    }

    /// A portal is judged when it is bound: running more of it (here SQL
    /// `FETCH`, which names it) runs only what that judgement covered.
    #[tokio::test]
    async fn binding_a_portal_is_judged_by_its_statement() {
        let pool = ParsePool::new().unwrap();
        let mut names = Names::default();
        assert_eq!(
            run(
                &pool,
                &mut names,
                vec![
                    parse_frame("del", "DELETE FROM t RETURNING id"),
                    bind_frame("c", "del"),
                    sync(),
                ]
            )
            .await,
            Classified::Judged(Write)
        );
        assert_eq!(
            run(
                &pool,
                &mut names,
                vec![parse_frame("drop", "DROP TABLE t"), sync()]
            )
            .await,
            Classified::Housekeeping,
            "preparing runs nothing"
        );
        assert_eq!(
            run(
                &pool,
                &mut names,
                vec![bind_frame("", "drop"), execute_frame(""), sync()]
            )
            .await,
            Classified::Judged(Schema)
        );
    }

    /// `EXECUTE name` inside a protocol statement runs whatever the name
    /// holds when the portal runs.
    #[tokio::test]
    async fn a_protocol_execute_is_judged_each_time_it_runs() {
        let pool = ParsePool::new().unwrap();
        let mut names = Names::default();
        run(&pool, &mut names, vec![query("PREPARE target AS SELECT 1")]).await;
        run(
            &pool,
            &mut names,
            vec![parse_frame("outer", "EXECUTE target"), sync()],
        )
        .await;
        assert_eq!(
            run(&pool, &mut names, vec![bind_frame("", "outer"), sync()]).await,
            Classified::Judged(Read)
        );
        run(
            &pool,
            &mut names,
            vec![query(
                "DEALLOCATE target; PREPARE target AS DELETE FROM t RETURNING 1",
            )],
        )
        .await;
        assert_eq!(
            run(&pool, &mut names, vec![execute_frame(""), sync()]).await,
            Classified::Judged(Write),
            "the unnamed portal runs the new target"
        );
        assert_eq!(
            run(
                &pool,
                &mut names,
                vec![bind_frame("named", "outer"), sync()]
            )
            .await,
            Classified::Forbidden(reason::NAMED_PORTAL_EXECUTE),
            "SQL could fetch a named portal out of the gateway's view"
        );
    }

    #[tokio::test]
    async fn statements_that_change_names_when_run_are_refused_at_parse() {
        let pool = ParsePool::new().unwrap();
        let mut names = Names::default();
        for sql in ["PREPARE p AS SELECT 1", "DEALLOCATE ALL"] {
            assert_eq!(
                run(&pool, &mut names, vec![parse_frame("", sql), sync()]).await,
                Classified::Forbidden(reason::UNCHECKABLE),
                "{sql}"
            );
        }
        assert_eq!(
            run(
                &pool,
                &mut names,
                vec![parse_frame("", "SELECT 1"), query("SELECT 2"), sync()]
            )
            .await,
            Classified::Forbidden(reason::UNCHECKABLE),
            "a simple query inside an extended batch"
        );
    }

    #[test]
    fn units_end_where_the_server_runs_them_and_are_bounded() {
        let mut unit = UnitBuffer::default();
        assert!(unit.push(query("SELECT 1")).unwrap(), "a query alone");
        assert_eq!(unit.take().len(), 1);
        assert!(unit.is_empty());

        assert!(!unit.push(parse_frame("", "SELECT 1")).unwrap());
        assert!(!unit.push(query("SELECT 2")).unwrap(), "not alone");
        assert!(unit.push(sync()).unwrap());
        unit.take();

        let big = Frame::new(b'd', &vec![0; MAX_UNIT_BYTES / 2]);
        assert!(!unit.push(big.clone()).unwrap());
        assert!(unit.push(big).is_err(), "over the byte bound");
        unit.take();

        for _ in 0..MAX_UNIT_MESSAGES {
            assert!(!unit.push(bind_frame("", "")).unwrap());
        }
        assert!(unit.push(bind_frame("", "")).is_err(), "over the count");
    }

    #[test]
    fn protocol_messages_read_their_names() {
        assert_eq!(
            parse_message(&parse_frame("q", "SELECT 1")).unwrap(),
            (b"q".to_vec(), "SELECT 1".to_string())
        );
        assert_eq!(
            bind_message(&bind_frame("p", "q")).unwrap(),
            (b"p".to_vec(), b"q".to_vec())
        );
        assert_eq!(
            close_message(&Frame::new(b'C', b"Sq\0")).unwrap(),
            (b'S', b"q".to_vec())
        );
        assert!(parse_message(&Frame::new(b'P', b"q")).is_err());
        // Names are bytes: one that is not UTF-8 still reads.
        assert_eq!(
            name_message(&Frame::new(b'E', b"\xff\0\0\0\0\0")).unwrap(),
            vec![0xff]
        );
    }
}
