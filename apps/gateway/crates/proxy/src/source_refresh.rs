//! A destination refused a value that came from a source: read it again.
//!
//! A source's value is cached ([`external_source`]'s value cache) and so is
//! the CONNECT answer that carries it. When the upstream answers 401 or 403
//! to a request that carried one, the value may have been rotated at the
//! source: the value is dropped, on this process and, through the flush
//! signal, on every other one, and so is the one CONNECT answer that
//! replays it, this session's for this host. Only the values the request
//! carried: another key's value for the same host stays. Its exact key, never a prefix,
//! so a burst of refusals never sweeps the shared store. Other sessions'
//! answers carrying the same value end within their window. The source
//! service allows a drop at most once per reference in a window, so a
//! destination that refuses every value does not turn each request into a
//! provider read.

use cache::CacheStore;
use common::service_ref::{ServiceKind, ServiceRef};
use hyper::StatusCode;
use tracing::info;

use crate::connect::{self, PolicyEngine, SourceValue};

/// Whether `status` says the destination refused the request's credential.
fn refuses_credential(status: StatusCode) -> bool {
    status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN
}

/// After an upstream answer: when it refused a request that carried source
/// values, drop those values and the session's CONNECT answer for `host`
/// (the host the answer was resolved for). `values` are the host's source
/// values and `carried` the services the request went out with
/// (`inject::apply_injections_tracked`): only a value whose key was
/// carried is dropped.
pub(crate) async fn after_response(
    status: StatusCode,
    values: &[SourceValue],
    carried: &[ServiceRef],
    engine: &PolicyEngine,
    cache: &dyn CacheStore,
    ctx: &context::ProxyContext,
    host: &str,
) {
    if !refuses_credential(status) || values.is_empty() {
        return;
    }
    let mut dropped_any = false;
    let was_carried = |value: &&SourceValue| {
        carried
            .iter()
            .any(|service| service.kind == ServiceKind::Secret && service.id == value.secret_id)
    };
    for value in values.iter().filter(was_carried) {
        if engine
            .sources
            .refused(&value.vault_id, &value.provider, &value.source_ref)
            .await
        {
            info!(
                secret_id = %value.secret_id,
                vault_id = %value.vault_id,
                provider = %value.provider,
                "source value refused upstream; reading it again"
            );
            dropped_any = true;
        }
    }
    let (Some(organization_id), Some(vault_id), Some(session_id)) = (
        ctx.organization_id.as_deref(),
        ctx.workspace_id.as_deref(),
        ctx.session_id.as_deref(),
    ) else {
        return;
    };
    if dropped_any {
        cache
            .del(&connect::connect_cache_key(
                organization_id,
                vault_id,
                session_id,
                host,
            ))
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_auth_refusal_reads_again() {
        assert!(refuses_credential(StatusCode::UNAUTHORIZED));
        assert!(refuses_credential(StatusCode::FORBIDDEN));
        for status in [
            StatusCode::OK,
            StatusCode::NOT_FOUND,
            StatusCode::TOO_MANY_REQUESTS,
            StatusCode::INTERNAL_SERVER_ERROR,
        ] {
            assert!(!refuses_credential(status), "{status}");
        }
    }

    fn value(vault: &str, source_ref: &str) -> SourceValue {
        keyed("s1", vault, source_ref)
    }

    fn keyed(secret_id: &str, vault: &str, source_ref: &str) -> SourceValue {
        SourceValue {
            secret_id: secret_id.into(),
            vault_id: vault.into(),
            provider: "onepassword".into(),
            source_ref: source_ref.into(),
            generation: None,
        }
    }

    /// Every value's key, as carried by the request.
    fn carried(values: &[SourceValue]) -> Vec<ServiceRef> {
        values
            .iter()
            .map(|value| ServiceRef::secret(&value.secret_id))
            .collect()
    }

    fn ctx(session: &str) -> context::ProxyContext {
        context::ProxyContext {
            workspace_id: Some("v1".into()),
            organization_id: Some("o1".into()),
            session_id: Some(session.into()),
            session_name: None,
            session_token: String::new(),
            unclaimed_until_ms: None,
        }
    }

    #[tokio::test]
    async fn a_refusal_drops_only_this_sessions_answer_once_per_window() {
        let engine = PolicyEngine::test_stub();
        let cache = cache::in_memory();
        let host = "api.example.com";
        let mine = connect::connect_cache_key("o1", "v1", "sess", host);
        let other_host = connect::connect_cache_key("o1", "v1", "sess", "other.example.com");
        let other_session = connect::connect_cache_key("o1", "v1", "sess2", host);
        let reseed = || async {
            for key in [&mine, &other_host, &other_session] {
                cache.set(key, &1u8, 60).await;
            }
        };
        reseed().await;
        let values = [value("v1", "op://vault/item/field")];
        let me = ctx("sess");

        // A refusal that is not about the credential keeps everything.
        after_response(
            StatusCode::NOT_FOUND,
            &values,
            &carried(&values),
            &engine,
            cache.as_ref(),
            &me,
            host,
        )
        .await;
        assert_eq!(cache.get::<u8>(&mine).await, Some(1));

        after_response(
            StatusCode::UNAUTHORIZED,
            &values,
            &carried(&values),
            &engine,
            cache.as_ref(),
            &me,
            host,
        )
        .await;
        assert_eq!(cache.get::<u8>(&mine).await, None, "this answer is dropped");
        assert_eq!(
            cache.get::<u8>(&other_host).await,
            Some(1),
            "another host's is kept"
        );
        assert_eq!(
            cache.get::<u8>(&other_session).await,
            Some(1),
            "another session's is kept"
        );

        // Within the window the same reference drops nothing again.
        reseed().await;
        after_response(
            StatusCode::FORBIDDEN,
            &values,
            &carried(&values),
            &engine,
            cache.as_ref(),
            &me,
            host,
        )
        .await;
        assert_eq!(cache.get::<u8>(&mine).await, Some(1));

        // A reference out of the provider's grammar drops nothing.
        after_response(
            StatusCode::UNAUTHORIZED,
            &[value("v1", "not-a-ref")],
            &[ServiceRef::secret("s1")],
            &engine,
            cache.as_ref(),
            &me,
            host,
        )
        .await;
        assert_eq!(cache.get::<u8>(&mine).await, Some(1));
    }

    /// Two source keys on one host and a request that carried only one: a
    /// refusal drops that one's value and leaves the other's.
    #[tokio::test]
    async fn a_refusal_drops_only_the_values_the_request_carried() {
        let engine = PolicyEngine::test_stub();
        let cache = cache::in_memory();
        let carried_value = keyed("s-a", "v1", "op://vault/a/field");
        let other_value = keyed("s-b", "v1", "op://vault/b/field");
        let values = [carried_value.clone(), other_value.clone()];

        after_response(
            StatusCode::UNAUTHORIZED,
            &values,
            &[
                ServiceRef::secret("s-a"),
                // An app connection with the other key's id is not that key.
                ServiceRef::app_connection("s-b"),
            ],
            &engine,
            cache.as_ref(),
            &ctx("sess"),
            "h",
        )
        .await;

        // A value dropped in the window is not dropped again, so a second
        // refusal tells which values the first one dropped.
        let source = &engine.sources;
        assert!(
            !source
                .refused(
                    &carried_value.vault_id,
                    "onepassword",
                    &carried_value.source_ref
                )
                .await,
            "the carried key's value was dropped"
        );
        assert!(
            source
                .refused(
                    &other_value.vault_id,
                    "onepassword",
                    &other_value.source_ref
                )
                .await,
            "the other key's value was kept"
        );
    }

    /// A shared store that fails the test on any prefix sweep.
    struct NoSweep(std::sync::Arc<dyn CacheStore>);

    #[async_trait::async_trait]
    impl CacheStore for NoSweep {
        async fn get_raw(&self, key: &str) -> Option<String> {
            self.0.get_raw(key).await
        }
        async fn set_raw(&self, key: &str, value: &str, ttl_secs: u64) {
            self.0.set_raw(key, value, ttl_secs).await;
        }
        async fn del(&self, key: &str) {
            self.0.del(key).await;
        }
        async fn del_by_prefix(&self, _prefix: &str) {
            panic!("a refusal must never sweep the shared store");
        }
        async fn del_by_parts(&self, _head: &str, _part: &str) {
            panic!("a refusal must never sweep the shared store");
        }
        async fn incr(&self, key: &str, ttl_secs: u64) -> Option<u64> {
            self.0.incr(key, ttl_secs).await
        }
        async fn incrby(&self, key: &str, amount: u64, ttl_secs: u64) -> Option<u64> {
            self.0.incrby(key, amount, ttl_secs).await
        }
    }

    #[tokio::test]
    async fn a_burst_of_refusals_never_sweeps_the_shared_store() {
        let engine = PolicyEngine::test_stub();
        let store = NoSweep(cache::in_memory());
        let values: Vec<_> = (0..50)
            .map(|i| value("v1", &format!("op://vault/item-{i}/field")))
            .collect();
        after_response(
            StatusCode::UNAUTHORIZED,
            &values,
            &carried(&values),
            &engine,
            &store,
            &ctx("sess"),
            "h",
        )
        .await;
    }
}
