//! A database login: the agent's OneCLI token and a connection id, turned
//! into an authorized session bound to that connection's stored target.
//!
//! The agent never holds the database password. It names the connection it
//! wants (the id shown in its connections list) and proves who it is with
//! its token; the gateway resolves the token to its agent session exactly as the HTTP
//! lanes do, checks that the session's list includes that connection, and only
//! then decrypts the stored credentials it will log in with.

use std::fmt;

use cache::CacheStore;
use context::{PolicyEngine, ProxyContext};
pub use proxy::connect::Stopped;
use proxy::connect::{self, ConnectError, ConnectResponse};
use tracing::warn;

use crate::statement::policy_host;
use crate::target::{DbTarget, TargetError};
use crate::Engine;

/// An agent authorized to use one stored connection.
pub struct Login {
    /// Who is connected, as every policy and telemetry call needs it.
    pub proxy_ctx: ProxyContext,
    /// The connection the agent named; statements are judged as its traffic.
    pub connection_id: String,
    /// Which sign-in of that connection this login was made with
    /// ([`db::AppConnectionRow::account_version`]).
    pub account_version: i32,
    /// Its label in the dashboard, for logs and approval cards.
    pub connection_label: Option<String>,
    /// The synthetic host every statement of this session is judged under.
    pub policy_host: String,
    /// The resolution this login was authorized by: the published policy
    /// rules and the workspace's available apps travel with it, so the
    /// per-statement decision never touches the database. A session
    /// re-reads it per unit ([`refresh`]).
    pub resolved: ConnectResponse,
    /// Where and how to log in upstream.
    pub target: DbTarget,
}

impl fmt::Debug for Login {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Login")
            .field("session_id", &self.proxy_ctx.session_id)
            .field("connection_id", &self.connection_id)
            .field("target", &self.target)
            .finish_non_exhaustive()
    }
}

/// Why a login was refused. Every variant is shown to the agent, and none
/// says more than the agent may know: a connection id it cannot use reads
/// the same whether it exists in another workspace or not at all.
#[derive(Debug)]
pub enum LoginError {
    /// The token was not accepted. What kind of refusal it was is for the
    /// door's count of refused credentials by address, never for the
    /// answer: a guess counts toward the block, a stopped session's own
    /// token does not.
    InvalidToken(proxy::throttle::Refusal),
    /// The token is an agent session's, and that session can no longer be
    /// used: over (ended, run out) or paused. Said as the HTTP doors say
    /// it, at the login and on a connection already open. Never counted
    /// toward an address's block: it is not a guess.
    Stopped(connect::Stopped),
    /// The session's list includes no connection with this id (or it was
    /// disconnected, or it belongs to another engine).
    NotInSession { service_id: String },
    /// The connection is selected but unusable as stored.
    BadTarget(TargetError),
    /// The gateway could not resolve the login (database or decryption).
    Unavailable,
}

impl fmt::Display for LoginError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidToken(_) => f.write_str(
                "the OneCLI token was not accepted; use your agent session's token as the password",
            ),
            Self::Stopped(connect::Stopped::Over) => f.write_str(
                "This agent session has ended or run out. OneCLI closed the connection. \
                 Do not retry with this token: ask your person to start a new session.",
            ),
            Self::Stopped(connect::Stopped::Paused) => {
                f.write_str(proxy::session_paused_text!("OneCLI closed the connection."))
            }
            Self::NotInSession { service_id } => write!(
                f,
                "this agent session does not include a database service with id \"{service_id}\"; \
                 a person can add it on the session's page, then use its id as the user name",
            ),
            Self::BadTarget(error) => error.fmt(f),
            Self::Unavailable => f.write_str(
                "the OneCLI gateway could not check this login right now; retry shortly",
            ),
        }
    }
}

impl std::error::Error for LoginError {}

/// The kind for a login whose session ids are gone from its context. It
/// logged in, so it is never counted toward an address's block.
const STOPPED: proxy::throttle::Refusal = proxy::throttle::Refusal::Stopped;

/// Completes when the agent session of `login` can no longer be used, and
/// says why. For a database connection that is open: it can be sent data
/// with no statement of its own to be judged (`LISTEN`), so its session is
/// watched for as long as it is open, on the session's one watch
/// ([`connect::open_connection_stopped`]), the one an open WebSocket has.
/// Never completes for a login with no session ids, which no login has.
pub fn stopped(
    login: &Login,
    policy_engine: &PolicyEngine,
) -> impl std::future::Future<Output = connect::Stopped> + Send + 'static {
    let ids = (
        login.proxy_ctx.organization_id.clone(),
        login.proxy_ctx.workspace_id.clone(),
        login.proxy_ctx.session_id.clone(),
    );
    let pool = policy_engine.pool.clone();
    async move {
        match ids {
            (Some(organization_id), Some(vault_id), Some(session_id)) => {
                connect::open_connection_stopped(&pool, &organization_id, &vault_id, &session_id)
                    .await
            }
            _ => std::future::pending().await,
        }
    }
}

/// Authorize `session_token` for the connection `connection_id` of `engine`.
pub async fn authorize(
    engine: &Engine,
    session_token: &str,
    connection_id: &str,
    policy_engine: &PolicyEngine,
    cache: &dyn CacheStore,
) -> Result<Login, LoginError> {
    let host = policy_host(connection_id, engine.zone);
    let resolved = connect::resolve(session_token, &host, policy_engine, cache)
        .await
        .map_err(|error| match error {
            ConnectError::InvalidToken => LoginError::InvalidToken(
                proxy::throttle::Refusal::of_refused(session_token, &error),
            ),
            ConnectError::StoppedSession => LoginError::Stopped(connect::Stopped::Over),
            ConnectError::PausedSession => LoginError::Stopped(connect::Stopped::Paused),
            ConnectError::Internal(detail) => {
                warn!(error = %format_args!("{detail:#}"), "database login: resolution failed");
                LoginError::Unavailable
            }
        })?;

    // The resolution lists the connections of the zone's provider that the
    // session's list includes, credentials still encrypted. The id must be one
    // of them; anything else is refused without saying why.
    let not_in_session = || LoginError::NotInSession {
        service_id: connection_id.to_string(),
    };
    let row = resolved
        .app_connections
        .iter()
        .find(|row| row.id == connection_id && row.provider == engine.provider)
        .ok_or_else(not_in_session)?;
    let encrypted = row.credentials.as_deref().ok_or_else(not_in_session)?;
    let owner = crypto::owners::APP_CONNECTION_CREDENTIALS.owner(&row.owner_org_id, &row.id);
    let decrypted = policy_engine
        .crypto
        .decrypt(encrypted, &owner)
        .await
        .map_err(|error| {
            warn!(connection_id, error = %error, "database login: credential decryption failed");
            LoginError::Unavailable
        })?;
    let target = DbTarget::from_credentials(decrypted.expose()).map_err(LoginError::BadTarget)?;

    let proxy_ctx = ProxyContext {
        workspace_id: resolved.workspace_id.clone(),
        organization_id: resolved.organization_id.clone(),
        session_id: resolved.session_id.clone(),
        session_name: resolved.session_name.clone(),
        session_token: session_token.to_string(),
        unclaimed_until_ms: resolved.unclaimed_until_ms,
    };
    Ok(Login {
        proxy_ctx,
        connection_id: connection_id.to_string(),
        account_version: row.account_version,
        connection_label: row.label.clone(),
        policy_host: host,
        target,
        resolved,
    })
}

/// Re-resolve a live session's services through the connect cache (one cache
/// read per unit while it is warm), so a service taken out of the
/// session, a changed rule, or an ended session reaches connections already
/// open. Returns the fresh resolution, or why the connection must end.
pub async fn refresh(
    login: &Login,
    engine: &Engine,
    policy_engine: &PolicyEngine,
    cache: &dyn CacheStore,
) -> Result<ConnectResponse, LoginError> {
    let (Some(org), Some(workspace), Some(session_id)) = (
        login.proxy_ctx.organization_id.as_deref(),
        login.proxy_ctx.workspace_id.as_deref(),
        login.proxy_ctx.session_id.as_deref(),
    ) else {
        return Err(LoginError::InvalidToken(STOPPED));
    };
    let resolved = connect::resolve_from_cache(
        connect::CachedSession {
            organization_id: org,
            workspace_id: workspace,
            session_id,
            token: &login.proxy_ctx.session_token,
        },
        &login.policy_host,
        policy_engine,
        cache,
    )
    .await
    .map_err(|error| match error {
        ConnectError::InvalidToken => LoginError::InvalidToken(STOPPED),
        ConnectError::StoppedSession => LoginError::Stopped(connect::Stopped::Over),
        ConnectError::PausedSession => LoginError::Stopped(connect::Stopped::Paused),
        ConnectError::Internal(detail) => {
            warn!(error = %format_args!("{detail:#}"), "database session: re-resolution failed");
            LoginError::Unavailable
        }
    })?;
    let still_listed = resolved
        .app_connections
        .iter()
        .any(|row| row.id == login.connection_id && row.provider == engine.provider);
    if still_listed {
        Ok(resolved)
    } else {
        Err(LoginError::NotInSession {
            service_id: login.connection_id.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refusals_never_echo_a_stored_value_and_name_the_fix() {
        let not_in_session = LoginError::NotInSession {
            service_id: "c1".into(),
        }
        .to_string();
        assert!(not_in_session.contains("\"c1\""));
        assert!(not_in_session.contains("a person can add it on the session's page"));
        assert!(LoginError::InvalidToken(STOPPED)
            .to_string()
            .contains("token"));
        // A stopped session reads as the HTTP doors say it, never as a
        // token that was not accepted.
        let over = LoginError::Stopped(connect::Stopped::Over).to_string();
        assert!(over.starts_with("This agent session has ended or run out."));
        assert!(over.contains("ask your person to start a new session"));
        let paused = LoginError::Stopped(connect::Stopped::Paused).to_string();
        // The whole text: its first and last sentences are shared with the
        // HTTP doors, and a change of either must be seen here.
        assert_eq!(
            paused,
            "This agent session is paused: what started it cannot use its vault now. OneCLI closed the connection. It works again when it can. Tell your person."
        );
        for said in [&over, &paused] {
            assert!(said.contains("OneCLI closed the connection"));
            assert!(!said.contains("not accepted"));
        }
        assert!(LoginError::BadTarget(TargetError::InvalidHost)
            .to_string()
            .contains("reconnect"));
    }
}
