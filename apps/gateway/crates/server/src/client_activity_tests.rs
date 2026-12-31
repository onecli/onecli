//! The clock a client's connection carries is marked by its socket, whichever
//! door it came through. The relay under a tunnel or a WebSocket asks that
//! clock whether bytes still move, so it has to see them under every TLS layer.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::routing::get;
use axum::{Extension, Router};
use proxy::relay::Activity;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

use crate::internal_sources::tests::state;
use crate::{forwarded, handle_plain_connection, hop, serve_tls, Hop};

/// A client's socket and the gateway's end of it.
async fn connection() -> (TcpStream, TcpStream) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("an address");
    let (client, accepted) = tokio::join!(TcpStream::connect(address), listener.accept());
    (client.expect("connected"), accepted.expect("accepted").0)
}

/// Routes that hand out the clock of the connection a request came on.
fn routes() -> (Router, mpsc::UnboundedReceiver<Arc<Activity>>) {
    let (sender, clocks) = mpsc::unbounded_channel();
    let route = get(
        move |Extension(clock): Extension<Arc<Activity>>| async move {
            sender.send(clock).expect("the test listens");
            "ok"
        },
    );
    (Router::new().route("/clock", route), clocks)
}

/// Ask for the clock of the connection `client` speaks on.
async fn clock_of<S>(
    client: &mut S,
    clocks: &mut mpsc::UnboundedReceiver<Arc<Activity>>,
) -> Arc<Activity>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    client
        .write_all(b"GET /clock HTTP/1.1\r\nHost: gateway.example.test\r\n\r\n")
        .await
        .expect("sent");
    let clock = tokio::time::timeout(Duration::from_secs(5), clocks.recv())
        .await
        .expect("the request carries a clock")
        .expect("a clock");
    let mut answer = Vec::new();
    while !answer.ends_with(b"ok") {
        assert_ne!(client.read_buf(&mut answer).await.expect("an answer"), 0);
    }
    clock
}

/// Send `piece`, too little for anything above the socket to read, and wait
/// for `clock` to show it.
async fn assert_marked_by(piece: &[u8], socket: &mut TcpStream, clock: &Activity) {
    const QUIET: Duration = Duration::from_millis(50);
    tokio::time::sleep(QUIET).await;
    let sent = Instant::now();
    socket.write_all(piece).await.expect("sent");
    // A clock the piece did not mark stays `QUIET` behind for good. Half of it
    // leaves room for the clock's whole milliseconds.
    while clock.idle_for() > sent.elapsed() + QUIET / 2 {
        assert!(sent.elapsed() < Duration::from_secs(5), "never marked");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn a_plain_client_marks_its_clock() {
    let (mut client, accepted) = connection().await;
    let (router, mut clocks) = routes();
    let peer = accepted.peer_addr().expect("a peer");
    tokio::spawn(handle_plain_connection(
        accepted,
        peer,
        Hop::Plain {
            session_token_refused: false,
        },
        forwarded::Listener::Main,
        state(context::PolicyEngine::test_stub()).await,
        router,
    ));

    let clock = clock_of(&mut client, &mut clocks).await;
    assert_marked_by(b"GET /cl", &mut client, &clock).await;
}

/// The first bytes of a TLS record are nothing to the TLS above the socket.
/// A WebSocket's own TLS inside this one sees even less of them.
#[tokio::test]
async fn a_client_on_the_gateways_own_tls_marks_its_clock_under_it() {
    let (client, accepted) = connection().await;
    let (router, mut clocks) = routes();
    let peer = accepted.peer_addr().expect("a peer");
    let state = state(context::PolicyEngine::test_stub()).await;
    let postgres = dbproxy_postgres::FrontDoor {
        ca: Arc::clone(&state.ca),
        policy_engine: Arc::clone(&state.policy_engine),
        cache: Arc::clone(&state.cache),
        approvals: Arc::clone(&state.approval_store),
        parse_pool: dbproxy::parse_pool::ParsePool::new().expect("parse threads"),
        slots: dbproxy::limits::SessionSlots::default(),
        cancels: dbproxy_postgres::cancel::CancelKeys::default(),
        public: None,
    };
    let dir = tempfile::tempdir().expect("a folder");
    let (key, cert) = ca::CertificateAuthority::generate_into(dir.path())
        .await
        .expect("a pair");
    let public = ca::public::PublicCert::load(&cert, &key).expect("the pair loads");
    let hop = hop::Configs::new(Arc::new(public));
    tokio::spawn(async move { serve_tls(accepted, peer, &hop, postgres, state, router).await });

    let name = rustls::pki_types::ServerName::try_from("gateway.example.test").expect("a name");
    let mut client = tokio_rustls::TlsConnector::from(crate::build_ws_tls_config(true))
        .connect(name, client)
        .await
        .expect("a handshake");

    let clock = clock_of(&mut client, &mut clocks).await;
    // The head of a record of 256 bytes, and four of them.
    let piece = [0x17, 0x03, 0x03, 0x01, 0x00, 1, 2, 3, 4];
    assert_marked_by(&piece, client.get_mut().0, &clock).await;
}
