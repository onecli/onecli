//! A response body that ends when its agent session can no longer be used.
//!
//! A request is judged when it arrives. Its answer can then stream for
//! minutes or hours (a model's stream, a watch endpoint, a long download),
//! and "ended" must mean ended for those bytes too. So a body that is still
//! streaming after [`WATCHED_AFTER`] joins its session's one watch
//! ([`crate::connect::open_connection_stopped`], the watch a WebSocket and
//! a tunnel use) and is cut when that watch says the session is over or
//! paused.
//!
//! Cut with an ERROR, never a clean end: the client's connection is broken
//! mid-body, so a chunked or content-length reader sees a failed transfer
//! and not a short answer that looks whole.
//!
//! What it costs: an answer that ends inside [`WATCHED_AFTER`], which is
//! nearly every one, costs one boxed future and one timer, dropped
//! unfired. No listener and no read. A longer one is one more listener on
//! the session's watch. Only the first listener of a session starts the
//! watch and its one read. Joining at once would cost that read on every
//! request of a session with nothing else open, which is why a body waits.
//! The listener leaves when the body ends or is dropped.
//!
//! The bounds, as for a WebSocket: told, within 10 seconds. Not told,
//! within 70. Run out: at its end date, or when the stream is one second
//! old if that is later.
//!
//! Not watched: the head of a body that the gateway reads before it
//! answers, to judge it (a 401 after an injected token, a 400 with no
//! credential, GitHub's 403, an approved request's answer). That read is
//! bounded in size and in time ([`crate::body::read_head`]), reaches no
//! agent until it is judged, and the rest of the body streams here.
//!
//! A live session's stream is never cut by this: the watch answers only on
//! a read that says the session stopped, and a read that fails closes
//! nothing except at the session's own end date.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use context::{BodyError, BodyStream};
use futures_util::{Stream, StreamExt};
use hyper::body::{Bytes, Frame};

use crate::connect::Stopped;

/// How long a body streams before it joins its session's watch. An answer
/// that ends sooner never asks anything. One that is still streaming when
/// its session stops inside this time is cut when this time has passed.
pub(crate) const WATCHED_AFTER: Duration = Duration::from_secs(1);

/// The error a body ends with when its session stopped.
fn cut(why: Stopped) -> BodyError {
    match why {
        Stopped::Over => BodyError::SessionOver,
        Stopped::Paused => BodyError::SessionPaused,
    }
}

struct Watched<S> {
    body: Pin<Box<S>>,
    stopped: Pin<Box<dyn Future<Output = Stopped> + Send>>,
    cut: bool,
}

/// `body`, ended with an error when `stopped` completes. `stopped` is not
/// polled before the body has streamed for [`WATCHED_AFTER`], so it must
/// do nothing until it is polled.
pub(crate) fn ends_with_its_session<S, W>(body: S, stopped: W) -> BodyStream
where
    S: Stream<Item = Result<Frame<Bytes>, BodyError>> + Send + 'static,
    W: Future<Output = Stopped> + Send + 'static,
{
    let watched = Watched {
        body: Box::pin(body),
        stopped: Box::pin(async move {
            tokio::time::sleep(WATCHED_AFTER).await;
            stopped.await
        }),
        cut: false,
    };
    Box::pin(futures_util::stream::unfold(
        watched,
        |mut watched| async move {
            if watched.cut {
                return None;
            }
            // The session first: a body that always has bytes ready would
            // otherwise never let the watch be heard.
            tokio::select! {
                biased;
                why = &mut watched.stopped => {
                    watched.cut = true;
                    Some((Err(cut(why)), watched))
                }
                // The body's own end drops `watched`, and with it the
                // listener on the session's watch.
                item = watched.body.next() => item.map(|item| (item, watched)),
            }
        },
    ))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use tokio::sync::{mpsc, oneshot};
    use tokio::time::Instant;

    use super::*;

    type Chunk = Result<Frame<Bytes>, BodyError>;

    /// What the test sends, as the upstream's body.
    fn fed(chunks: mpsc::UnboundedReceiver<Chunk>) -> impl Stream<Item = Chunk> + Send {
        futures_util::stream::unfold(chunks, |mut chunks| async move {
            chunks.recv().await.map(|item| (item, chunks))
        })
    }

    fn chunk(text: &'static str) -> Chunk {
        Ok(Frame::data(Bytes::from_static(text.as_bytes())))
    }

    fn text(item: Option<Chunk>) -> String {
        let frame = item.expect("an item").expect("a chunk");
        String::from_utf8(frame.into_data().expect("data").to_vec()).expect("text")
    }

    /// The next item, inside a limit: on paused time a read that nothing
    /// will ever wake would hang the run with no test named.
    async fn next(body: &mut BodyStream) -> Option<Chunk> {
        tokio::time::timeout(Duration::from_secs(600), body.next())
            .await
            .expect("the read returns")
    }

    /// An upstream the test feeds by hand, and a session it stops by hand.
    fn stream() -> (
        mpsc::UnboundedSender<Chunk>,
        oneshot::Sender<Stopped>,
        BodyStream,
    ) {
        let (upstream, chunks) = mpsc::unbounded_channel();
        let (stop, stopped) = oneshot::channel();
        let body = ends_with_its_session(fed(chunks), async move {
            match stopped.await {
                Ok(why) => why,
                // Nobody stops it: the session lives for ever.
                Err(_) => std::future::pending().await,
            }
        });
        (upstream, stop, body)
    }

    /// One chunk, then the upstream holds. The session stops: the next
    /// read is an error that says why, and then the stream is done.
    #[tokio::test(start_paused = true)]
    async fn a_stream_in_flight_is_cut_with_an_error_when_its_session_stops() {
        for why in [Stopped::Over, Stopped::Paused] {
            let (upstream, stop, mut body) = stream();
            upstream.send(chunk("one")).expect("sent");
            assert_eq!(text(body.next().await), "one");

            tokio::time::sleep(Duration::from_secs(30)).await;
            let asked = Instant::now();
            stop.send(why).expect("stopped");
            let cut = next(&mut body)
                .await
                .expect("an item")
                .expect_err("an error");
            assert_eq!(asked.elapsed(), Duration::ZERO, "cut at once");
            assert!(
                matches!(
                    (why, &cut),
                    (Stopped::Over, BodyError::SessionOver)
                        | (Stopped::Paused, BodyError::SessionPaused)
                ),
                "{cut}"
            );
            assert!(body.next().await.is_none(), "nothing after the error");
            // The upstream's sender is still open: the cut did not wait for it.
            drop(upstream);
        }
    }

    /// A session that stops while the body is younger than the wait is cut
    /// when the wait has passed, not later.
    #[tokio::test(start_paused = true)]
    async fn a_young_stream_is_cut_when_it_has_streamed_for_the_wait() {
        let (upstream, stop, mut body) = stream();
        let started = Instant::now();
        upstream.send(chunk("one")).expect("sent");
        assert_eq!(text(body.next().await), "one");
        stop.send(Stopped::Over).expect("stopped");
        assert!(next(&mut body).await.expect("an item").is_err());
        assert_eq!(started.elapsed(), WATCHED_AFTER);
        drop(upstream);
    }

    /// A live session's stream is never cut: chunks over ten minutes, with
    /// long silences between them, all arrive, and the stream ends cleanly
    /// when the upstream does.
    #[tokio::test(start_paused = true)]
    async fn a_live_sessions_stream_of_minutes_is_not_cut() {
        let (upstream, _stop, mut body) = stream();
        for _ in 0..10 {
            tokio::time::sleep(Duration::from_secs(60)).await;
            upstream.send(chunk("more")).expect("sent");
            assert_eq!(text(body.next().await), "more");
        }
        drop(upstream);
        assert!(body.next().await.is_none(), "a clean end");
    }

    /// A body with bytes always ready still hears that its session stopped.
    #[tokio::test(start_paused = true)]
    async fn a_stream_that_never_waits_is_cut_too() {
        let stopped = async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            Stopped::Over
        };
        let always = futures_util::stream::repeat_with(|| chunk("x")).then(|item| async {
            // A fast upstream, but one that lets time pass.
            tokio::time::sleep(Duration::from_millis(1)).await;
            item
        });
        let mut body = ends_with_its_session(always, stopped);
        let started = Instant::now();
        let mut chunks = 0;
        while let Some(Ok(_)) = body.next().await {
            chunks += 1;
            assert!(chunks < 100_000, "never cut");
        }
        assert!(chunks > 1000);
        assert!(
            started.elapsed() <= WATCHED_AFTER + Duration::from_secs(5) + Duration::from_millis(1)
        );
    }

    /// An answer that ends inside the wait never polls the watch at all,
    /// so it starts none and reads nothing.
    #[tokio::test(start_paused = true)]
    async fn a_short_answer_never_asks_about_its_session() {
        let asked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = Arc::clone(&asked);
        let stopped = async move {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
            std::future::pending::<Stopped>().await
        };
        let short = futures_util::stream::iter([chunk("all of it")]);
        let mut body = ends_with_its_session(short, stopped);
        assert_eq!(text(body.next().await), "all of it");
        assert!(body.next().await.is_none());
        assert!(!asked.load(std::sync::atomic::Ordering::SeqCst));
    }

    /// A stream that ends by itself lets go of its listener at that moment,
    /// before the body is even dropped: no listener is left per request.
    #[tokio::test(start_paused = true)]
    async fn a_stream_that_ends_by_itself_releases_its_listener() {
        let listener = Arc::new(());
        let held = Arc::clone(&listener);
        let stopped = async move {
            let _held = held;
            std::future::pending::<Stopped>().await
        };
        let (upstream, chunks) = mpsc::unbounded_channel();
        let mut body = ends_with_its_session(fed(chunks), stopped);
        upstream.send(chunk("one")).expect("sent");
        assert_eq!(text(body.next().await), "one");
        // Long enough to have joined the watch.
        tokio::time::sleep(Duration::from_secs(5)).await;
        upstream.send(chunk("two")).expect("sent");
        assert_eq!(text(body.next().await), "two");
        assert_eq!(
            Arc::strong_count(&listener),
            2,
            "it listens while it streams"
        );
        drop(upstream);
        assert!(body.next().await.is_none());
        assert_eq!(Arc::strong_count(&listener), 1, "released at the end");
        // And a body dropped before it joined releases it as well. One that
        // joined and is dropped: `open_watch`'s tests, on the real watch.
        let held = Arc::clone(&listener);
        let body = ends_with_its_session(futures_util::stream::pending::<Chunk>(), async move {
            let _held = held;
            std::future::pending::<Stopped>().await
        });
        drop(body);
        assert_eq!(Arc::strong_count(&listener), 1);
    }
}
