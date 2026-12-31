//! The byte relay under the open lane's tunnels and the MITM lane's WebSocket
//! sessions: copy in both directions, propagate a half-close, give up on a
//! pipe nothing has used for a while, and count what crossed.
//!
//! One relay, not one per caller: the two need exactly the same thing, and a
//! second copy of a byte pump is how one of them ends up closing on a rule the
//! other does not.

use std::future::Future;
use std::io::IoSlice;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
// tokio's, not std's: the same clock `timeout` runs on, so a paused test
// clock advances both together.
use tokio::time::Instant;

/// How long the WHOLE pipe may be silent before it is closed.
///
/// Measured across both directions: a long download with a silent client is
/// alive, and closing its upload side after ten quiet minutes would make the
/// server abort it. Only a pipe neither side has used for this long is idle.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(600);

/// One TLS record. Most of what crosses a tunnel is TLS, so a read rarely has
/// to split a record and a write rarely has to coalesce two.
const BUFFER_SIZE: usize = 16 * 1024;

/// Bytes moved through a relay, readable while it runs and after it ends,
/// however it ended. The caller owns it, so a relay cut short from outside
/// (shutdown, a reset) still reports what it carried.
#[derive(Debug, Default)]
pub struct Meter {
    to_server: AtomicU64,
    to_client: AtomicU64,
}

impl Meter {
    #[must_use]
    pub fn to_server(&self) -> u64 {
        self.to_server.load(Ordering::Relaxed)
    }

    #[must_use]
    pub fn to_client(&self) -> u64 {
        self.to_client.load(Ordering::Relaxed)
    }
}

/// When the pipe last moved a byte, in either direction. Shared by the two
/// copies, so each can tell "I am quiet" from "the pipe is quiet", and by the
/// [`Watched`] sockets under the pipe's TLS, which see bytes move while the
/// relay only waits.
#[derive(Debug)]
pub struct Activity {
    started: Instant,
    last_ms: AtomicU64,
}

impl Default for Activity {
    fn default() -> Self {
        Self {
            started: Instant::now(),
            last_ms: AtomicU64::new(0),
        }
    }
}

impl Activity {
    fn touch(&self) {
        // u64 millis is 584 million years; the cast cannot truncate.
        self.last_ms
            .store(self.started.elapsed().as_millis() as u64, Ordering::Relaxed);
    }

    /// How long ago the last byte moved.
    #[must_use]
    pub fn idle_for(&self) -> Duration {
        self.started
            .elapsed()
            .saturating_sub(Duration::from_millis(self.last_ms.load(Ordering::Relaxed)))
    }
}

/// A socket that marks `activity` whenever bytes cross it.
///
/// It goes UNDER a TLS layer. TLS takes a whole record from the relay at once
/// and sends it while the relay waits in `flush`, and hands a record up only
/// once all of it is in. Seen from above, a peer that needs longer than the
/// idle time for one record looks silent in both cases.
#[derive(Debug)]
pub struct Watched<IO> {
    io: IO,
    activity: Arc<Activity>,
}

impl<IO> Watched<IO> {
    pub fn new(io: IO, activity: Arc<Activity>) -> Self {
        Self { io, activity }
    }

    fn mark(&self, written: Poll<std::io::Result<usize>>) -> Poll<std::io::Result<usize>> {
        if matches!(written, Poll::Ready(Ok(n)) if n > 0) {
            self.activity.touch();
        }
        written
    }
}

impl<IO: AsyncRead + Unpin> AsyncRead for Watched<IO> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let read = Pin::new(&mut self.io).poll_read(cx, buf);
        if buf.filled().len() > before {
            self.activity.touch();
        }
        read
    }
}

impl<IO: AsyncWrite + Unpin> AsyncWrite for Watched<IO> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let written = Pin::new(&mut self.io).poll_write(cx, buf);
        self.mark(written)
    }

    // Passed on, not left to the default: TLS sends its records in one
    // vectored write, and the default would send them one at a time.
    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        let written = Pin::new(&mut self.io).poll_write_vectored(cx, bufs);
        self.mark(written)
    }

    fn is_write_vectored(&self) -> bool {
        self.io.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

/// Relay bytes between `client` and `server` until both directions have
/// ended, one fails, or the pipe has been idle for `idle`.
///
/// A direction ends when its reader hits EOF; the peer's write side is shut
/// down so it learns that too (the half-close a plain TCP proxy owes both
/// ends), and the other direction keeps going until it ends on its own. An
/// error in either direction ends the relay at once: the caller drops the
/// streams, which closes what is left.
///
/// `activity` is the clock the [`Watched`] sockets under these streams mark.
pub async fn relay<C, S>(
    client: &mut C,
    server: &mut S,
    idle: Duration,
    activity: &Activity,
    meter: &Meter,
) -> std::io::Result<()>
where
    C: AsyncRead + AsyncWrite + Unpin,
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (client_read, client_write) = tokio::io::split(client);
    let (server_read, server_write) = tokio::io::split(server);
    // Older than this pipe when a socket under it is: the idle time starts now.
    activity.touch();

    tokio::try_join!(
        copy_direction(client_read, server_write, idle, activity, &meter.to_server),
        copy_direction(server_read, client_write, idle, activity, &meter.to_client),
    )?;
    Ok(())
}

async fn copy_direction<R, W>(
    mut reader: R,
    mut writer: W,
    idle: Duration,
    activity: &Activity,
    moved: &AtomicU64,
) -> std::io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buf = vec![0u8; BUFFER_SIZE];
    loop {
        let Some(read) = unless_idle(reader.read(&mut buf), idle, activity).await else {
            return Ok(());
        };
        let n = read?;
        if n == 0 {
            break;
        }
        // Bytes that arrived late in a quiet spell get a whole `idle` to be
        // written, not the little that was left of it.
        activity.touch();

        let write = async {
            let mut rest = &buf[..n];
            while !rest.is_empty() {
                let taken = writer.write(rest).await?;
                if taken == 0 {
                    return Err(std::io::Error::from(std::io::ErrorKind::WriteZero));
                }
                // A peer that takes its bytes slowly is still using the pipe.
                activity.touch();
                // Counted as taken, so a piece cut short still counts what
                // went. A TLS writer has taken bytes once they are in its
                // buffer, which can be before they are on the wire.
                moved.fetch_add(taken as u64, Ordering::Relaxed);
                rest = &rest[taken..];
            }
            // A TLS writer holds bytes it was given until flushed; without this the
            // tail of a message waits for the peer's next write.
            writer.flush().await
        };
        // A peer that stopped reading blocks the write for as long as it likes,
        // so the write is bounded like the read.
        let Some(written) = unless_idle(write, idle, activity).await else {
            return Ok(());
        };
        written?;
        activity.touch();
    }
    // EOF: pass the half-close on. Best effort: a peer that has already
    // gone away makes this fail, and that changes nothing about the outcome.
    let _ = unless_idle(writer.shutdown(), idle, activity).await;
    Ok(())
}

/// Wait for `step`, or `None` once the pipe has been idle for `idle`.
///
/// Each wait is only for what is left of the pipe's idle budget. When it runs
/// out the budget is recomputed: the other direction may have moved bytes
/// meanwhile, in which case `step` carries on where it was; if not, the pipe is
/// idle.
async fn unless_idle<F: Future>(step: F, idle: Duration, activity: &Activity) -> Option<F::Output> {
    let mut step = std::pin::pin!(step);
    loop {
        let remaining = idle.saturating_sub(activity.idle_for());
        if remaining.is_zero() {
            return None;
        }
        if let Ok(output) = tokio::time::timeout(remaining, step.as_mut()).await {
            return Some(output);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use tokio::io::{duplex, BufStream, DuplexStream};

    const IDLE: Duration = Duration::from_secs(5);

    /// The relay over streams with no socket under them to watch.
    async fn relay<C, S>(
        client: &mut C,
        server: &mut S,
        idle: Duration,
        meter: &Meter,
    ) -> std::io::Result<()>
    where
        C: AsyncRead + AsyncWrite + Unpin,
        S: AsyncRead + AsyncWrite + Unpin,
    {
        super::relay(client, server, idle, &Activity::default(), meter).await
    }

    /// Two duplex pairs: the relay sits between `client_far`/`server_far`'s
    /// near ends; the test speaks from the far ends.
    fn pipes() -> (
        tokio::io::DuplexStream,
        tokio::io::DuplexStream,
        tokio::io::DuplexStream,
        tokio::io::DuplexStream,
    ) {
        let (client_near, client_far) = duplex(64 * 1024);
        let (server_near, server_far) = duplex(64 * 1024);
        (client_near, client_far, server_near, server_far)
    }

    #[tokio::test]
    async fn carries_bytes_both_ways_and_counts_them() {
        let (mut client_near, mut client_far, mut server_near, mut server_far) = pipes();
        let meter = Meter::default();

        let relayed = async { relay(&mut client_near, &mut server_near, IDLE, &meter).await };
        let traffic = async {
            client_far.write_all(b"hello server").await.unwrap();
            let mut buf = [0u8; 12];
            server_far.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"hello server");

            server_far
                .write_all(b"hi client, long reply")
                .await
                .unwrap();
            let mut buf = [0u8; 21];
            client_far.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"hi client, long reply");

            // Both ends hang up: the relay ends cleanly.
            client_far.shutdown().await.unwrap();
            server_far.shutdown().await.unwrap();
        };
        let (result, ()) = tokio::join!(relayed, traffic);
        result.expect("relay ends cleanly");
        assert_eq!(meter.to_server(), 12);
        assert_eq!(meter.to_client(), 21);
    }

    /// A TLS stream (the usual upstream) keeps what it was given until it is
    /// flushed, so a message that does not fill its buffer must still arrive
    /// without the peer sending anything more.
    #[tokio::test]
    async fn flushes_each_write_through_a_buffering_peer() {
        let (mut client_near, mut client_far, server_near, mut server_far) = pipes();
        let mut server_near = tokio::io::BufStream::new(server_near);
        let meter = Meter::default();

        let relayed = async { relay(&mut client_near, &mut server_near, IDLE, &meter).await };
        let traffic = async {
            client_far.write_all(b"ping").await.unwrap();
            let mut buf = [0u8; 4];
            tokio::time::timeout(Duration::from_secs(1), server_far.read_exact(&mut buf))
                .await
                .expect("the write is flushed, not held in the peer's buffer")
                .unwrap();
            assert_eq!(&buf, b"ping");

            client_far.shutdown().await.unwrap();
            server_far.shutdown().await.unwrap();
        };
        let (result, ()) = tokio::join!(relayed, traffic);
        result.expect("relay ends cleanly");
    }

    /// EOF on one side is passed to the other as a half-close, and the
    /// opposite direction keeps flowing until it ends on its own.
    #[tokio::test]
    async fn propagates_a_half_close_and_keeps_the_other_direction_open() {
        let (mut client_near, mut client_far, mut server_near, mut server_far) = pipes();
        let meter = Meter::default();

        let relayed = async { relay(&mut client_near, &mut server_near, IDLE, &meter).await };
        let traffic = async {
            client_far.write_all(b"request").await.unwrap();
            client_far.shutdown().await.unwrap();

            let mut request = Vec::new();
            // read_to_end returns only once the relay has shut down the
            // server's write side, so the half-close arrived.
            server_far.read_to_end(&mut request).await.unwrap();
            assert_eq!(request, b"request");

            // The server can still answer on the other direction.
            server_far.write_all(b"response").await.unwrap();
            server_far.shutdown().await.unwrap();
            let mut response = Vec::new();
            client_far.read_to_end(&mut response).await.unwrap();
            assert_eq!(response, b"response");
        };
        let (result, ()) = tokio::join!(relayed, traffic);
        result.expect("relay ends cleanly");
        assert_eq!(meter.to_server(), 7);
        assert_eq!(meter.to_client(), 8);
    }

    /// A pipe nobody uses closes after `idle`, and the meter still reports
    /// what crossed before it went quiet.
    #[tokio::test(start_paused = true)]
    async fn closes_once_the_whole_pipe_is_idle() {
        let (mut client_near, mut client_far, mut server_near, _server_far) = pipes();
        let meter = Meter::default();

        let relayed = async { relay(&mut client_near, &mut server_near, IDLE, &meter).await };
        let traffic = async {
            client_far.write_all(b"one byte please").await.unwrap();
            // Then silence. Paused time auto-advances to the relay's timer.
        };
        let started = Instant::now();
        let (result, ()) = tokio::join!(relayed, traffic);
        result.expect("idle is a clean end");
        let elapsed = started.elapsed();
        assert!(elapsed >= IDLE, "closed after {elapsed:?}, before idle");
        assert!(
            elapsed < IDLE * 2,
            "closed after {elapsed:?}, long after idle"
        );
        assert_eq!(meter.to_server(), 15);
    }

    /// Activity in ONE direction keeps the whole pipe alive: a silent client
    /// downloading for longer than `idle` must not have its upload side cut.
    #[tokio::test(start_paused = true)]
    async fn one_active_direction_keeps_the_quiet_one_alive() {
        let (mut client_near, mut client_far, mut server_near, mut server_far) = pipes();
        let meter = Meter::default();

        let relayed = async { relay(&mut client_near, &mut server_near, IDLE, &meter).await };
        let traffic = async {
            // Server streams one chunk every idle/2 for 3 × idle: the client
            // direction is silent the whole time.
            for _ in 0..6 {
                tokio::time::sleep(IDLE / 2).await;
                server_far.write_all(b"chunk").await.unwrap();
                let mut buf = [0u8; 5];
                client_far.read_exact(&mut buf).await.unwrap();
            }
            // The upload side was never shut down behind the client's back:
            // it can still speak.
            client_far.write_all(b"late upload").await.unwrap();
            let mut buf = [0u8; 11];
            server_far.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"late upload");
            client_far.shutdown().await.unwrap();
            server_far.shutdown().await.unwrap();
        };
        let (result, ()) = tokio::join!(relayed, traffic);
        result.expect("relay ends cleanly");
        assert_eq!(meter.to_client(), 30);
        assert_eq!(meter.to_server(), 11);
    }

    /// Let a pipe whose server stopped reading run dry: `sent` bytes from the
    /// client, then silence. Returns how long the relay took to give up.
    async fn time_to_close_with_a_stuck_server(sent: usize) -> Duration {
        let (mut client_near, mut client_far) = duplex(64 * 1024);
        let (server_near, _server_never_reads) = duplex(16);
        // Buffers like a TLS writer: a small message blocks in the flush, one
        // bigger than the buffer already in the write.
        let mut server_near = tokio::io::BufStream::new(server_near);
        let meter = Meter::default();
        client_far.write_all(&vec![b'x'; sent]).await.unwrap();

        let started = Instant::now();
        tokio::time::timeout(
            IDLE * 10,
            relay(&mut client_near, &mut server_near, IDLE, &meter),
        )
        .await
        .expect("the relay gave up on the stuck server")
        .expect("idle is a clean end");
        started.elapsed()
    }

    /// A peer that stopped reading does not hold the pipe open past `idle`,
    /// whether the bytes are stuck in the flush or in the write itself.
    #[tokio::test(start_paused = true)]
    async fn closes_when_a_write_is_stuck_for_the_whole_idle_time() {
        for sent in [200, 40_000] {
            let elapsed = time_to_close_with_a_stuck_server(sent).await;
            assert!(
                elapsed >= IDLE,
                "{sent} bytes: closed after {elapsed:?}, before idle"
            );
            assert!(
                elapsed < IDLE * 2,
                "{sent} bytes: closed after {elapsed:?}, long after idle"
            );
        }
    }

    /// The part of a piece a peer took before it stopped is in the count,
    /// though the piece never went out whole.
    #[tokio::test(start_paused = true)]
    async fn counts_what_a_peer_took_before_it_stopped_reading() {
        let (mut client_near, mut client_far) = duplex(64 * 1024);
        let (mut server_near, _server_never_reads) = duplex(16);
        let meter = Meter::default();
        client_far.write_all(&[b'x'; 200]).await.unwrap();

        relay(&mut client_near, &mut server_near, IDLE, &meter)
            .await
            .expect("idle is a clean end");
        assert_eq!(meter.to_server(), 16);
        assert_eq!(meter.to_client(), 0);
    }

    /// A message that arrives when the idle time is nearly over still gets
    /// through to a peer that is slow to take it, even one with no room for
    /// its first byte yet.
    #[tokio::test(start_paused = true)]
    async fn a_message_late_in_a_quiet_spell_still_reaches_a_slow_reader() {
        let (mut client_near, mut client_far) = duplex(64 * 1024);
        let (mut server_near, mut server_far) = duplex(16);
        let meter = Meter::default();

        let relayed = async { relay(&mut client_near, &mut server_near, IDLE, &meter).await };
        let traffic = async {
            // Fills the pipe to the server, so the late message has to wait.
            client_far.write_all(&[b'x'; 16]).await.unwrap();
            tokio::time::sleep(IDLE - Duration::from_millis(10)).await;
            client_far.write_all(&[b'x'; 200]).await.unwrap();
            tokio::time::sleep(IDLE / 2).await;
            let mut buf = [0u8; 216];
            server_far.read_exact(&mut buf).await.unwrap();
            client_far.shutdown().await.unwrap();
            server_far.shutdown().await.unwrap();
        };
        // Bounded: a relay that gives up early leaves the reader waiting.
        let (result, ()) =
            tokio::time::timeout(IDLE * 10, async { tokio::join!(relayed, traffic) })
                .await
                .expect("every byte arrived");
        result.expect("relay ends cleanly");
        assert_eq!(meter.to_server(), 216);
    }

    /// The other direction still moving bytes keeps a slow write waiting,
    /// exactly as it keeps a quiet read waiting.
    #[tokio::test(start_paused = true)]
    async fn a_busy_direction_keeps_a_stuck_write_alive() {
        let (mut client_near, mut client_far) = duplex(64 * 1024);
        let (mut server_near, mut server_far) = duplex(16);
        let meter = Meter::default();

        let relayed = async { relay(&mut client_near, &mut server_near, IDLE, &meter).await };
        let traffic = async {
            client_far.write_all(&[b'x'; 200]).await.unwrap();
            // The server talks for 3 × idle before it reads anything.
            for _ in 0..6 {
                tokio::time::sleep(IDLE / 2).await;
                server_far.write_all(b"chunk").await.unwrap();
                let mut buf = [0u8; 5];
                client_far.read_exact(&mut buf).await.unwrap();
            }
            let mut buf = [0u8; 200];
            server_far.read_exact(&mut buf).await.unwrap();
            client_far.shutdown().await.unwrap();
            server_far.shutdown().await.unwrap();
        };
        // Bounded: a relay that gives up early leaves the reader waiting.
        let (result, ()) =
            tokio::time::timeout(IDLE * 10, async { tokio::join!(relayed, traffic) })
                .await
                .expect("every byte arrived");
        result.expect("relay ends cleanly");
        assert_eq!(meter.to_server(), 200);
        assert_eq!(meter.to_client(), 30);
    }

    /// A peer that takes one message a little at a time is slow, not idle,
    /// however many idle spells the whole message needs.
    #[tokio::test(start_paused = true)]
    async fn a_slow_reader_gets_the_whole_message() {
        let (mut client_near, mut client_far) = duplex(64 * 1024);
        let (mut server_near, mut server_far) = duplex(16);
        let meter = Meter::default();

        let relayed = async { relay(&mut client_near, &mut server_near, IDLE, &meter).await };
        let traffic = async {
            client_far.write_all(&[b'x'; 160]).await.unwrap();
            // Ten reads, half an idle spell apart: five spells in all.
            for _ in 0..10 {
                tokio::time::sleep(IDLE / 2).await;
                let mut buf = [0u8; 16];
                server_far.read_exact(&mut buf).await.unwrap();
            }
            client_far.shutdown().await.unwrap();
            server_far.shutdown().await.unwrap();
        };
        let (result, ()) =
            tokio::time::timeout(IDLE * 10, async { tokio::join!(relayed, traffic) })
                .await
                .expect("every byte arrived");
        result.expect("relay ends cleanly");
        assert_eq!(meter.to_server(), 160);
    }

    /// A peer that never finishes its close (a TLS goodbye it does not read)
    /// is given up on like any other silence.
    #[tokio::test(start_paused = true)]
    async fn closes_when_passing_the_half_close_on_is_stuck() {
        struct NeverCloses;
        impl AsyncWrite for NeverCloses {
            fn poll_write(
                self: Pin<&mut Self>,
                _: &mut Context<'_>,
                buf: &[u8],
            ) -> Poll<std::io::Result<usize>> {
                Poll::Ready(Ok(buf.len()))
            }
            fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
                Poll::Ready(Ok(()))
            }
            fn poll_shutdown(
                self: Pin<&mut Self>,
                _: &mut Context<'_>,
            ) -> Poll<std::io::Result<()>> {
                Poll::Pending
            }
        }

        let (mut client_near, mut client_far) = duplex(64);
        let (server_reads, _server_silent) = duplex(64);
        let mut server_near = tokio::io::join(server_reads, NeverCloses);
        let meter = Meter::default();
        client_far.shutdown().await.unwrap();

        tokio::time::timeout(
            IDLE * 10,
            relay(&mut client_near, &mut server_near, IDLE, &meter),
        )
        .await
        .expect("the relay gave up on the stuck close")
        .expect("idle is a clean end");
    }

    type NearTls = tokio_rustls::client::TlsStream<Watched<DuplexStream>>;
    type FarTls = tokio_rustls::server::TlsStream<DuplexStream>;

    /// The relay's end of a TLS connection and the peer's, over a pipe that
    /// holds 16 bytes, and the clock the pipe marks.
    async fn tls_to_a_peer() -> (NearTls, FarTls, Arc<Activity>) {
        use rustls::pki_types::{pem::PemObject as _, CertificateDer, ServerName};
        const HOST: &str = "peer.example.com";

        ca::install_crypto_provider();
        let dir = std::env::temp_dir().join(format!("onecli-relay-{}", uuid::Uuid::new_v4()));
        let authority = ca::CertificateAuthority::load_or_generate(&dir)
            .await
            .unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        let mut roots = rustls::RootCertStore::empty();
        roots
            .add(CertificateDer::from_pem_slice(authority.ca_cert_pem().as_bytes()).unwrap())
            .unwrap();
        let config = rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth();

        let mut accepts = (*authority.server_config_for_host(HOST).unwrap()).clone();
        // Sent after the handshake, when nobody reads this narrow pipe yet.
        accepts.send_tls13_tickets = 0;

        let activity = Arc::default();
        let (near, far) = duplex(16);
        let (near, far) = tokio::join!(
            tokio_rustls::TlsConnector::from(Arc::new(config)).connect(
                ServerName::try_from(HOST).unwrap(),
                Watched::new(near, Arc::clone(&activity)),
            ),
            tokio_rustls::TlsAcceptor::from(Arc::new(accepts)).accept(far),
        );
        (near.unwrap(), far.unwrap(), activity)
    }

    /// A TLS peer that takes one record a few bytes at a time gets all of it.
    /// The record left the relay in one write, so only the socket under the
    /// TLS can tell this peer from one that stopped reading.
    #[tokio::test(start_paused = true)]
    async fn a_slow_tls_reader_gets_the_whole_record() {
        let (mut client_near, mut client_far) = duplex(64 * 1024);
        let (mut server_near, mut server_far, activity) = tls_to_a_peer().await;
        let meter = Meter::default();

        let relayed = super::relay(&mut client_near, &mut server_near, IDLE, &activity, &meter);
        let traffic = async {
            client_far.write_all(&[b'x'; 160]).await.unwrap();
            let (socket, session) = server_far.get_mut();
            let mut got = Vec::new();
            while got.len() < 160 {
                tokio::time::sleep(IDLE / 2).await;
                let mut piece = [0u8; 16];
                let n = socket.read(&mut piece).await.unwrap();
                assert_ne!(n, 0, "closed with {} of 160 bytes through", got.len());
                session.read_tls(&mut &piece[..n]).unwrap();
                session.process_new_packets().unwrap();
                // `WouldBlock` until the record is whole.
                let _ = session.reader().read_to_end(&mut got);
            }
            assert_eq!(got, [b'x'; 160]);
        };
        tokio::select! {
            biased;
            () = traffic => {}
            _ = relayed => panic!("the relay gave up on a peer that was still reading"),
        }
    }

    /// The same record the other way: a TLS peer that sends it a few bytes at
    /// a time is not silent, though nothing can be read until it is whole.
    #[tokio::test(start_paused = true)]
    async fn a_slow_tls_sender_gets_its_whole_record_through() {
        let (mut client_near, mut client_far) = duplex(64 * 1024);
        let (mut server_near, mut server_far, activity) = tls_to_a_peer().await;
        let meter = Meter::default();

        let relayed = super::relay(&mut client_near, &mut server_near, IDLE, &activity, &meter);
        let traffic = async {
            let (socket, session) = server_far.get_mut();
            session.writer().write_all(&[b'x'; 160]).unwrap();
            let mut record = Vec::new();
            while session.wants_write() {
                session.write_tls(&mut record).unwrap();
            }
            for piece in record.chunks(16) {
                tokio::time::sleep(IDLE / 2).await;
                socket.write_all(piece).await.unwrap();
            }
            let mut got = [0u8; 160];
            client_far.read_exact(&mut got).await.unwrap();
            assert_eq!(got, [b'x'; 160]);
        };
        tokio::select! {
            biased;
            () = traffic => {}
            _ = relayed => panic!("the relay gave up on a peer that was still sending"),
        }
    }

    /// A TLS peer that takes some of a record and then stops is given up on
    /// one idle spell after the last byte it took, and no later.
    #[tokio::test(start_paused = true)]
    async fn a_tls_peer_that_stops_reading_is_closed_after_the_idle_time() {
        let (mut client_near, mut client_far) = duplex(64 * 1024);
        let (mut server_near, mut server_far, activity) = tls_to_a_peer().await;
        let meter = Meter::default();
        client_far.write_all(&[b'x'; 160]).await.unwrap();

        let relayed = async {
            super::relay(&mut client_near, &mut server_near, IDLE, &activity, &meter)
                .await
                .expect("idle is a clean end");
            Instant::now()
        };
        let reads_once = async {
            tokio::time::sleep(IDLE / 2).await;
            let taken = server_far.get_mut().0.read(&mut [0u8; 16]).await.unwrap();
            assert_ne!(taken, 0);
            Instant::now()
        };
        let (closed, last_read) =
            tokio::time::timeout(IDLE * 10, async { tokio::join!(relayed, reads_once) })
                .await
                .expect("the relay gave up on the stuck peer");
        let waited = closed - last_read;
        assert!(waited >= IDLE, "closed after {waited:?}, before idle");
        assert!(
            waited < IDLE * 2,
            "closed after {waited:?}, long after idle"
        );
        assert_eq!(meter.to_server(), 160, "the TLS writer took all of it");
    }

    /// A plain write under a buffer is marked as a vectored one is.
    #[tokio::test(start_paused = true)]
    async fn a_slow_reader_behind_a_buffer_gets_the_whole_message() {
        let (mut client_near, mut client_far) = duplex(64 * 1024);
        let (server_near, mut server_far) = duplex(16);
        let activity = Arc::default();
        let mut server_near = BufStream::new(Watched::new(server_near, Arc::clone(&activity)));
        let meter = Meter::default();

        let relayed = super::relay(&mut client_near, &mut server_near, IDLE, &activity, &meter);
        let traffic = async {
            client_far.write_all(&[b'x'; 160]).await.unwrap();
            for _ in 0..10 {
                tokio::time::sleep(IDLE / 2).await;
                server_far.read_exact(&mut [0u8; 16]).await.unwrap();
            }
            client_far.shutdown().await.unwrap();
            server_far.shutdown().await.unwrap();
        };
        let (result, ()) =
            tokio::time::timeout(IDLE * 10, async { tokio::join!(relayed, traffic) })
                .await
                .expect("every byte arrived");
        result.expect("relay ends cleanly");
        assert_eq!(meter.to_server(), 160);
    }

    /// A clock older than the pipe does not cost the pipe any idle time: a
    /// connection can wait a long while before it becomes a tunnel.
    #[tokio::test(start_paused = true)]
    async fn the_idle_time_starts_with_the_relay_not_with_the_clock() {
        let (mut client_near, _client_far, mut server_near, _server_far) = pipes();
        let activity = Activity::default();
        tokio::time::sleep(IDLE * 3).await;

        let started = Instant::now();
        super::relay(
            &mut client_near,
            &mut server_near,
            IDLE,
            &activity,
            &Meter::default(),
        )
        .await
        .expect("idle is a clean end");
        assert!(started.elapsed() >= IDLE);
    }
}
