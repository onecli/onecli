//! The proxy pipeline: CONNECT resolution and the MITM request path.
//!
//! [`connect`] resolves what to do for an agent + host combination (policy,
//! injections, app connections); the stage modules then carry a proxied
//! request end to end:
//!
//! - [`mitm`]: TLS interception with generated leaf certificates
//! - [`forward`]: request forwarding, header filtering, policy enforcement,
//!   unconnected-app interception
//! - [`websocket`]: the upgrade leg, credential-injected and piped
//! - [`hooks`]: the pre/post-forward extension points
//! - [`finalizers`] / [`transforms`]: request signing and body transforms
//! - [`response`]: pre-built gateway responses
//! - [`egress`]: the destination guard — no non-public upstream without an
//!   operator allowlist entry
#[cfg(test)]
mod allow_plain_http_pg_test;
pub mod approval_enrich;
pub mod aws_answer;
pub mod body;
#[cfg(test)]
mod byoc_groups_pg_test;
pub mod command;
pub mod connect;
#[cfg(test)]
mod custom_oauth_hosts_pg_test;
pub mod egress;
pub mod finalizers;
pub mod forward;
pub mod git_answer;
pub mod git_ops;
pub mod github_org_access;
#[cfg(test)]
mod guidance_connections_pg_test;
pub mod hints;
pub mod hooks;
pub mod kept;
pub mod links;
pub mod llm_chain;
pub mod log_redact;
pub mod method_override;
pub mod mitm;
#[cfg(test)]
mod open_call_check_pg_test;
pub mod refresh;
pub mod relay;
#[cfg(test)]
mod release_check_pg_test;
pub mod request_path;
pub mod response;
#[cfg(test)]
mod secret_versions_pg_test;
pub mod service_answer;
#[cfg(test)]
mod service_deleted_pg_test;
#[cfg(test)]
mod service_enabled_pg_test;
#[cfg(test)]
mod session_pg_test;
mod session_stream;
#[cfg(test)]
mod shared_github_source_pg_test;
mod source_refresh;
#[cfg(test)]
mod source_value_pg_test;
pub mod stale_token;
#[cfg(any(test, feature = "test-support"))]
pub mod test_support;
pub mod throttle;
pub mod transforms;
pub mod tunnel;
pub mod unclaimed;
#[cfg(test)]
mod vault_borrow_pg_test;
#[cfg(test)]
mod vault_fence_pg_test;
pub mod websocket;
