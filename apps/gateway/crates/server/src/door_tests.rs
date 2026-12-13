//! The plain proxy door and the address form, each driven whole: a real
//! HTTP request to the door's own handler, a session found in a real
//! database, and a paired password manager that HAS a login for the host.
//!
//! What they hold: on both doors a session that lists the manager gets the
//! manager's credential for a host the vault holds nothing for, and gets
//! none for a host the vault holds a key for that a person set to never.
//! CONNECT applies the same rule (`source_rules`), and its tunnel asks it
//! again on every request (`proxy::mitm`).
//!
//! The upstream is never reached. The destination is loopback, which the
//! destination guard refuses, and its allowlist is read once for the
//! process from the environment: opening it here would change it under
//! every other test. So whether the door held a credential is read from
//! the manager's count of how often it was asked, and from what the door
//! does next:
//!
//! - the plain proxy, asked over `http://`: with a credential it refuses
//!   to send one in the clear (`cleartext_refused`). With none it goes on
//!   to dial, and the guard refuses the address
//!   (`destination_not_allowed`).
//! - the address form: with a credential it goes on to dial
//!   (`destination_not_allowed`). With none it sends nothing
//!   (`no_service`).
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use base64::Engine as _;
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::Request;
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use proxy::connect::{self, ConnectResponse};
use proxy::test_support as fixtures;

use super::{
    build_http_client, build_ws_tls_config, forwarded, handle_address_form, handle_http_proxy,
    GatewayState, Hop,
};

/// A password manager that has a login for every host, and counts how
/// often it is asked.
pub(crate) struct HasALogin {
    pub(crate) asked: AtomicUsize,
}

impl HasALogin {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            asked: AtomicUsize::new(0),
        })
    }
    pub(crate) fn asked(&self) -> usize {
        self.asked.load(Ordering::SeqCst)
    }
}

#[async_trait::async_trait]
impl external_source::ExternalSourceProvider for HasALogin {
    fn provider_name(&self) -> &'static str {
        "bitwarden"
    }
    async fn pair(
        &self,
        _: &str,
        _: &serde_json::Value,
    ) -> anyhow::Result<external_source::PairResult> {
        anyhow::bail!("not paired in this test")
    }
    async fn request_credential(
        &self,
        _: &str,
        _: &str,
    ) -> Option<external_source::ExternalSourceCredential> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        Some(external_source::ExternalSourceCredential {
            username: Some("me".to_string()),
            password: Some("from-the-password-manager".to_string()),
        })
    }
    async fn status(&self, _: &str) -> external_source::ProviderStatus {
        external_source::ProviderStatus {
            connected: true,
            name: None,
            status_data: None,
        }
    }
    async fn disconnect(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

/// The host every scene asks for: loopback, which the destination guard
/// refuses, on a port nothing listens on.
const HOST: &str = "127.0.0.1";
const AUTHORITY: &str = "127.0.0.1:9";

/// Which door a scene knocks on.
#[derive(Clone, Copy)]
enum Door {
    PlainProxy,
    AddressForm,
}

/// One gateway state on the test database, with the stand-in manager, and
/// one live session whose answer for [`HOST`] is `answer`.
struct World {
    state: GatewayState,
    manager: Arc<HasALogin>,
    token: String,
}

/// What the vault holds for [`HOST`], as the resolver would have cached it
/// for a session that lists the password manager.
fn listing_the_manager() -> ConnectResponse {
    ConnectResponse {
        sources: vec!["bitwarden".to_string()],
        ..Default::default()
    }
}

/// Make the rows of one session under `prefix`, cache `answer` for it, and
/// build the state. `None` when no test database is set.
async fn world(prefix: &str, answer: ConnectResponse) -> Option<World> {
    let pool = fixtures::test_pool().await?;
    ca::install_crypto_provider();
    let (org, vault, session) = (
        format!("{prefix}org"),
        format!("{prefix}v"),
        format!("{prefix}s"),
    );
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
    fixtures::org(&pool, &org).await;
    fixtures::workspace(&pool, &vault, &org).await;
    fixtures::vault_profile(&pool, &vault, &org).await;
    let token = fixtures::session_row(&pool, &session, &vault, &org).await;

    let policy_engine = Arc::new(fixtures::engine_with_pepper(
        &pool,
        std::time::Duration::from_secs(1),
    ));
    let cache = cache::in_memory();
    let answer = ConnectResponse {
        workspace_id: Some(vault.clone()),
        organization_id: Some(org.clone()),
        session_id: Some(session.clone()),
        session_name: Some(session.clone()),
        ..answer
    };
    let key = connect::connect_cache_key(&org, &vault, &session, HOST);
    connect::seed_connect_cache(cache.as_ref(), &org, &key, &token, &answer).await;

    let manager = HasALogin::new();
    let data_dir = std::env::temp_dir().join(format!("onecli-door-test-{prefix}"));
    tokio::fs::create_dir_all(&data_dir)
        .await
        .expect("a data dir");
    let state = GatewayState {
        ca: Arc::new(
            ca::CertificateAuthority::load_or_generate(&data_dir)
                .await
                .expect("a certificate authority"),
        ),
        http_client: build_http_client(false),
        http_client_no_verify: build_http_client(true),
        skip_verify_hosts: Arc::new(Vec::new()),
        ws_connector: tokio_rustls::TlsConnector::from(build_ws_tls_config(false)),
        ws_connector_no_verify: tokio_rustls::TlsConnector::from(build_ws_tls_config(true)),
        policy_engine,
        cache,
        external_source_service: Arc::new(external_source::ExternalSourceService::new(
            vec![manager.clone()],
            pool,
        )),
        approval_store: approval::in_memory(),
        flush_signal: cache::flush::none(),
    };
    Some(World {
        state,
        manager,
        token,
    })
}

/// Send one GET for [`AUTHORITY`] to `door`, served by the door's own
/// handler on a real socket, and give back the status and the body.
async fn knock(door: Door, world: &World) -> (u16, serde_json::Value) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let address = listener.local_addr().expect("its address");
    let state = world.state.clone();
    let served = tokio::spawn(async move {
        let (socket, peer) = listener.accept().await.expect("a client");
        let service = service_fn(move |req: Request<Incoming>| {
            let state = state.clone();
            async move { serve(door, req, peer, state).await }
        });
        let _ = hyper::server::conn::http1::Builder::new()
            .serve_connection(TokioIo::new(socket), service)
            .await;
    });

    let request = match door {
        Door::PlainProxy => {
            let basic =
                base64::engine::general_purpose::STANDARD.encode(format!("agent:{}", world.token));
            format!(
                "GET http://{AUTHORITY}/v1/models HTTP/1.1\r\nHost: {AUTHORITY}\r\n\
                 Proxy-Authorization: Basic {basic}\r\nConnection: close\r\n\r\n"
            )
        }
        Door::AddressForm => format!(
            "GET /r/{AUTHORITY}/v1/models HTTP/1.1\r\nHost: gateway.test\r\n\
             Authorization: Bearer {}\r\nConnection: close\r\n\r\n",
            world.token
        ),
    };
    let mut client = TcpStream::connect(address).await.expect("the door");
    client
        .write_all(request.as_bytes())
        .await
        .expect("the request");
    let mut raw = Vec::new();
    client.read_to_end(&mut raw).await.expect("the answer");
    served.abort();

    let text = String::from_utf8_lossy(&raw);
    let status = text
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .unwrap_or_else(|| panic!("no status line in {text:?}"));
    let body = text.split_once("\r\n\r\n").map_or("", |(_, body)| body);
    // A chunked body: the JSON is the text between the first and the last
    // brace.
    let json = match (body.find('{'), body.rfind('}')) {
        (Some(from), Some(to)) => serde_json::from_str(&body[from..=to]).unwrap_or_default(),
        _ => serde_json::Value::Null,
    };
    (status, json)
}

async fn serve(
    door: Door,
    req: Request<Incoming>,
    peer: SocketAddr,
    state: GatewayState,
) -> Result<hyper::Response<axum::body::Body>, anyhow::Error> {
    match door {
        Door::PlainProxy => handle_http_proxy(req, peer, state).await,
        Door::AddressForm => {
            // TLS here, as on a gateway with its public pair: a session
            // token over plain would be refused before the door is reached.
            handle_address_form(req, peer, Hop::Tls, forwarded::Listener::Main, state).await
        }
    }
}

/// The vault holds a key for the host that a person set to never.
fn with_a_key_set_to_never() -> ConnectResponse {
    ConnectResponse {
        intercept: true,
        withheld: vec![connect::Withheld {
            service_id: "sec-1".to_string(),
            provider: None,
            why: connect::Withholding::Never,
        }],
        ..listing_the_manager()
    }
}

/// What a door answered: its status and its `error` code.
fn answered(status: u16, body: &serde_json::Value) -> (u16, Option<&str>) {
    (status, body["error"].as_str())
}

#[tokio::test]
async fn the_plain_proxy_gives_a_listed_password_managers_credential() {
    let Some(world) = world("doorpp1", listing_the_manager()).await else {
        return;
    };
    let (status, body) = knock(Door::PlainProxy, &world).await;
    assert_eq!(world.manager.asked(), 1, "the manager was not asked");
    // It held a credential: that is what it will not send in the clear.
    assert_eq!(answered(status, &body), (403, Some("cleartext_refused")));
}

#[tokio::test]
async fn the_plain_proxy_gives_none_for_a_key_set_to_never() {
    let Some(world) = world("doorpp2", with_a_key_set_to_never()).await else {
        return;
    };
    let (status, body) = knock(Door::PlainProxy, &world).await;
    assert_eq!(world.manager.asked(), 0, "the manager stood in for the key");
    // It held none: nothing to refuse in the clear, so it went on to dial.
    assert_eq!(
        answered(status, &body),
        (403, Some("destination_not_allowed"))
    );
}

#[tokio::test]
async fn the_address_form_gives_a_listed_password_managers_credential() {
    let Some(world) = world("dooraf1", listing_the_manager()).await else {
        return;
    };
    let (status, body) = knock(Door::AddressForm, &world).await;
    assert_eq!(world.manager.asked(), 1, "the manager was not asked");
    // It held a credential: it went on to dial.
    assert_eq!(
        answered(status, &body),
        (403, Some("destination_not_allowed"))
    );
}

#[tokio::test]
async fn the_address_form_gives_none_for_a_key_set_to_never() {
    let Some(world) = world("dooraf2", with_a_key_set_to_never()).await else {
        return;
    };
    let (status, body) = knock(Door::AddressForm, &world).await;
    assert_eq!(world.manager.asked(), 0, "the manager stood in for the key");
    // It held none: this door sends nothing without one.
    assert_eq!(answered(status, &body), (403, Some("no_service")));
}
