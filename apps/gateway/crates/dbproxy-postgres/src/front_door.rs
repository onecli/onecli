//! The PostgreSQL front door: one accepted TCP connection, from its first
//! byte to the end of its session.
//!
//! 1. [`client::accept`] brings the session's connection into TLS and reads its
//!    startup packet (or handles a cancel request).
//! 2. The session's token and the connection id it named are authorized
//!    ([`dbproxy::login::authorize`]); the database it asked for must be the
//!    connection's own.
//! 3. The gateway logs in to the real server ([`server::connect`]) with the
//!    stored credentials, then completes the agent's login with the server's
//!    parameters and a cancel key of its own.
//! 4. [`Session`] judges and relays every unit until either side
//!    closes.
//!
//! Every failure before the session is answered with an `ErrorResponse` the
//! agent's client shows, so a misconfigured agent learns what to fix.

use std::sync::Arc;

use approval::ApprovalStore;
use cache::CacheStore;
use context::PolicyEngine;
use dbproxy::gate::Gate;
use dbproxy::limits::{SessionSlots, LOGIN_TIMEOUT};
use dbproxy::login::{self, LoginError};
use dbproxy::parse_pool::ParsePool;
use dbproxy::Engine;
use tokio::net::TcpStream;
use tracing::{debug, info, warn};

use crate::cancel::CancelKeys;
use crate::client::{self, ClientStream, Opening, StartError, Started};
use crate::server::{self, ServerSession};
use crate::session::Session;
use crate::wire::{self, Frame, FrameReader};

/// PostgreSQL as the front door serves it.
pub const ENGINE: Engine = Engine {
    provider: apps::POSTGRES_PROVIDER,
    zone: apps::POSTGRES_POLICY_ZONE,
    display_name: "PostgreSQL",
    scheme: "postgresql",
};

/// What every session on this instance shares.
#[derive(Clone)]
pub struct FrontDoor {
    pub ca: Arc<ca::CertificateAuthority>,
    pub policy_engine: Arc<PolicyEngine>,
    pub cache: Arc<dyn CacheStore>,
    pub approvals: Arc<dyn ApprovalStore>,
    pub parse_pool: ParsePool,
    pub slots: SessionSlots,
    pub cancels: CancelKeys,
    /// The gateway's public pair, when one is set.
    pub public: Option<client::PublicPostgres>,
}

impl FrontDoor {
    /// Serve one connection whose first byte said it speaks PostgreSQL.
    /// `client` is the client's address, for the log lines.
    pub async fn serve(&self, tcp: TcpStream, client: std::net::SocketAddr) {
        let _ = tcp.set_nodelay(true);
        dbproxy::limits::enable_keepalive(&tcp);
        let opened = tokio::time::timeout(
            LOGIN_TIMEOUT,
            client::accept(tcp, &self.ca, self.public.as_ref(), &self.cancels),
        )
        .await;
        self.serve_opened(opened, client).await;
    }

    /// Serve a direct TLS connection whose handshake is done: the shared
    /// port read its ClientHello, saw the `postgresql` ALPN, and picked the
    /// certificate.
    pub async fn serve_tls(&self, tls: client::ClientStream, client: std::net::SocketAddr) {
        let _ = tls.get_ref().0.set_nodelay(true);
        dbproxy::limits::enable_keepalive(tls.get_ref().0);
        let opened = tokio::time::timeout(LOGIN_TIMEOUT, client::accept_tls(tls)).await;
        self.serve_opened(opened, client).await;
    }

    async fn serve_opened(
        &self,
        opened: Result<Result<Opening, StartError>, tokio::time::error::Elapsed>,
        client: std::net::SocketAddr,
    ) {
        let started = match opened {
            Ok(Ok(Opening::Session(started))) => started,
            Ok(Ok(Opening::Cancelled)) => return,
            Ok(Err(StartError::Plaintext)) => {
                debug!(peer = %client, "database client refused: no TLS");
                return;
            }
            Ok(Err(StartError::Malformed(detail))) => {
                debug!(peer = %client, %detail, "database client refused at startup");
                return;
            }
            Err(_) => {
                debug!(peer = %client, "database client took too long to start");
                return;
            }
        };
        if let Err(error) = self.session(*started, client).await {
            debug!(peer = %client, %error, "database session ended with an error");
        }
    }

    async fn session(&self, started: Started, client: std::net::SocketAddr) -> anyhow::Result<()> {
        let Started {
            mut conn,
            connection_id,
            database,
            parameters,
            refused_parameter,
            unrecognized_options,
            wants_newer_minor,
        } = started;
        // The same count of refused credentials by address as the proxy's
        // door, so guessing tokens here is no cheaper than there. A blocked
        // address is refused before its token is asked for.
        let throttle = &dbproxy::throttle::THROTTLE;
        let now = std::time::Instant::now();
        if let Some(secs) = throttle.blocked(client.ip(), now) {
            throttle.refused(client.ip(), dbproxy::throttle::Refusal::Throttled, now);
            let message = format!(
                "too many refused OneCLI tokens from this address; wait {secs} seconds, then retry with your agent session's token as the password"
            );
            return refuse(&mut conn, "53300", &message).await;
        }
        let login = tokio::time::timeout(LOGIN_TIMEOUT, async {
            let token = client::read_token(&mut conn).await?;
            let login = login::authorize(
                &ENGINE,
                &token,
                &connection_id,
                &self.policy_engine,
                self.cache.as_ref(),
            )
            .await;
            anyhow::Ok(login)
        })
        .await;
        let login = match login {
            Ok(Ok(Ok(login))) => login,
            Ok(Ok(Err(error))) => {
                // Every refused token is written down by its kind, as at the
                // proxy's door. A stopped session's own token is one of
                // them, and is never counted toward the address's block.
                let refused = match &error {
                    LoginError::InvalidToken(kind) => Some(*kind),
                    LoginError::Stopped(_) => Some(dbproxy::throttle::Refusal::Stopped),
                    LoginError::NotInSession { .. }
                    | LoginError::BadTarget(_)
                    | LoginError::Unavailable => None,
                };
                if let Some(kind) = refused {
                    throttle.refused(client.ip(), kind, std::time::Instant::now());
                }
                let sqlstate = match error {
                    LoginError::InvalidToken(_) => "28P01",
                    LoginError::NotInSession { .. } | LoginError::Stopped(_) => "28000",
                    LoginError::BadTarget(_) | LoginError::Unavailable => "08004",
                };
                return refuse(&mut conn, sqlstate, &error.to_string()).await;
            }
            Ok(Err(error)) => return Err(error),
            Err(_) => return refuse(&mut conn, "08004", "the login took too long").await,
        };
        if !database.is_empty() && database != login.target.database && database != connection_id {
            let message = format!(
                "this connection reaches the database \"{}\", not \"{database}\"; connect to it, or connect another database in the OneCLI dashboard",
                login.target.database
            );
            return refuse(&mut conn, "3D000", &message).await;
        }
        if let Some(why) = refused_parameter {
            let message = format!("OneCLI refused a startup parameter: {why}");
            return refuse(&mut conn, "42501", &message).await;
        }
        // A login always names its agent session: the slots are counted by
        // it, so it is never made up.
        let Some(session_id) = login.proxy_ctx.session_id.clone() else {
            return refuse(
                &mut conn,
                "28000",
                "OneCLI found no agent session for this login",
            )
            .await;
        };
        let _slot = match self.slots.claim(&session_id) {
            Ok(slot) => slot,
            Err(full) => return refuse(&mut conn, "53300", &full.to_string()).await,
        };

        let application_name = format!(
            "onecli:{}",
            login
                .proxy_ctx
                .session_name
                .as_deref()
                .unwrap_or(&session_id)
        );
        let mut upstream_parameters: Vec<(&str, &str)> = parameters
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        // Pinned so the gateway splits SQL text exactly as the server does.
        upstream_parameters.push(("client_encoding", "UTF8"));
        upstream_parameters.push(("standard_conforming_strings", "on"));
        upstream_parameters.push(("application_name", &application_name));
        let connected = tokio::time::timeout(
            LOGIN_TIMEOUT,
            server::connect(&login.target, &upstream_parameters),
        )
        .await;
        let ServerSession {
            conn: mut upstream,
            parameters: server_parameters,
            cancel_key,
        } = match connected {
            Ok(Ok(session)) => session,
            Ok(Err(error)) => return refuse(&mut conn, "08001", &error.to_string()).await,
            Err(_) => {
                return refuse(
                    &mut conn,
                    "08001",
                    "the database server did not answer in time",
                )
                .await
            }
        };
        let powers = server::role_powers(&mut upstream).await?;
        // The dashboard's warning reads this; a failed write only delays it.
        // CONNECT resolution can be cached: never stamp newer credentials (or
        // a moved row) with the role observed through the older snapshot.
        if let (Some(workspace_id), Some(organization_id), Some(expected)) = (
            login.proxy_ctx.workspace_id.as_deref(),
            login.proxy_ctx.organization_id.as_deref(),
            login
                .resolved
                .app_connections
                .iter()
                .find(|row| row.id == login.connection_id),
        ) {
            if let Err(error) = db::record_app_connection_superuser(
                &self.policy_engine.pool,
                expected,
                workspace_id,
                organization_id,
                powers.superuser,
            )
            .await
            {
                warn!(connection_id = %login.connection_id, %error, "could not record the role's superuser flag");
            }
        }
        let Some(registration) = self.cancels.register(&login.target, cancel_key.clone()) else {
            return refuse(
                &mut conn,
                "08004",
                "the gateway could not start the session",
            )
            .await;
        };

        let mut greeting: Vec<Frame> = Vec::new();
        if wants_newer_minor || !unrecognized_options.is_empty() {
            greeting.push(wire::negotiate_protocol_version(&unrecognized_options));
        }
        greeting.push(wire::auth_ok());
        greeting.extend(server_parameters);
        if powers.superuser {
            greeting.push(wire::notice_response(
                "01000",
                "this OneCLI connection logs in as a database superuser (or a role with access to the server's files or programs), which can reach past the statement checks OneCLI applies",
                Some("connect it with a role that has only the privileges the agent needs"),
            ));
        }
        greeting.push(wire::backend_key_data(
            registration.process_id,
            &registration.secret,
        ));
        greeting.push(wire::ready_for_query(wire::TxStatus::Idle));
        wire::write_frames(conn.stream(), &greeting).await?;
        info!(
            connection_id = %login.connection_id,
            session_id = %session_id,
            superuser = powers.superuser,
            "database session started"
        );

        let result = Session {
            gate: Gate {
                engine: &ENGINE,
                login: &login,
                resolved: login.resolved.clone(),
                cache: self.cache.as_ref(),
                approvals: &self.approvals,
                pool: &self.policy_engine.pool,
                policy_engine: &self.policy_engine,
            },
            policy_engine: &self.policy_engine,
            parse_pool: &self.parse_pool,
            client: conn,
            server: upstream,
            cancel_key,
        }
        .run()
        .await;
        drop(registration);
        if let Err(error) = &result {
            warn!(connection_id = %login.connection_id, %error, "database session failed");
        }
        result
    }
}

/// Answer a login failure in a form the client shows, then end.
async fn refuse(
    conn: &mut FrameReader<ClientStream>,
    sqlstate: &str,
    message: &str,
) -> anyhow::Result<()> {
    let frame = wire::error_response("FATAL", sqlstate, message, None);
    wire::write_frames(conn.stream(), [&frame]).await?;
    Ok(())
}
