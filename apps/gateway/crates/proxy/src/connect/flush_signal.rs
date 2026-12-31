//! This process's side of the flush signal (`cache::flush`): a received
//! message drops the workspace's opened rules from the plain cache and this
//! process's memory of stopped sessions, and a reopened subscription drops
//! them all. Either one also has the sessions with a WebSocket or a tunnel
//! open read again (`open_watch`).

use std::sync::Arc;

use cache::flush::{FlushHandler, Refused, Signal};
use tracing::{info, warn};

use super::sealed::{plain_cache, PlainCache};

/// Drops entries of one [`PlainCache`] on the signal.
pub struct PlainCacheFlush {
    plain: &'static PlainCache,
}

impl PlainCacheFlush {
    #[must_use]
    pub fn new(plain: &'static PlainCache) -> Self {
        Self { plain }
    }
}

impl FlushHandler for PlainCacheFlush {
    fn on_message(&self, payload: &str) {
        match Signal::decode(payload) {
            // The publishing process receives its own message too. It has
            // already dropped the workspace, and dropping it again is
            // harmless, so its own messages are not filtered out.
            Ok(Signal::Workspace(message)) => {
                self.plain.drop_workspace(&message.workspace);
                // What the process that took the flush did for itself: a
                // session that ran out and was given more time works at
                // once here too.
                super::forget_stopped_sessions_of(&message.workspace);
                // And what its sessions keep open is read again.
                super::vault_flushed(&message.workspace);
                // Ids only: the message carries nothing else.
                info!(workspace_id = %message.workspace, "flush signal: workspace dropped");
            }
            // The sources' own handler drops it (`external_source`).
            Ok(Signal::SourceValue(_)) => {}
            // A fixed line per reason: never the body.
            Err(Refused::Shape) => warn!("flush signal refused: not the message's shape"),
            Err(Refused::Version) => warn!("flush signal refused: unknown version"),
            Err(Refused::NoWorkspace) => warn!("flush signal refused: no workspace"),
            Err(Refused::NoSourceValue) => warn!("flush signal refused: no source value"),
        }
    }

    fn on_reconnect(&self) {
        // Messages sent while the subscription was down are lost, so nothing
        // opened before it can be trusted to be current.
        self.plain.clear();
        super::forget_stopped_sessions();
        super::flushes_may_be_lost();
    }
}

/// The handler for this process's plain cache.
#[must_use]
pub fn handler() -> Arc<dyn FlushHandler> {
    Arc::new(PlainCacheFlush::new(plain_cache()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::sealed::{open, seal, CacheSlot, PLAIN_TTL};
    use cache::flush::{FlushSignal, InProcessBus};
    use crypto::CryptoService;
    use inject::{Injection, InjectionRule};

    fn crypto() -> CryptoService {
        CryptoService::from_base64_key("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=").expect("key")
    }

    fn rules(value: &str) -> Vec<InjectionRule> {
        vec![InjectionRule {
            path_pattern: "*".into(),
            injections: vec![Injection::SetHeader {
                name: "authorization".into(),
                value: value.into(),
            }],
            secret: None,
            llm: None,
            service: None,
            allow_plain_http: false,
        }]
    }

    /// One gateway process: its plain cache, subscribed to the bus.
    fn process(bus: &InProcessBus) -> &'static PlainCache {
        let plain: &'static PlainCache = Box::leak(Box::new(PlainCache::new(PLAIN_TTL, 100)));
        bus.subscribe(Arc::new(PlainCacheFlush::new(plain)));
        plain
    }

    /// The slot a test blob of `workspace` is sealed for.
    fn slot(workspace: &str) -> CacheSlot<'_> {
        CacheSlot {
            organization_id: "org",
            key: workspace,
        }
    }

    /// Open a fresh blob into `plain`, returning the blob so a test can
    /// check later whether it is still a hit.
    async fn warm(
        crypto: &CryptoService,
        plain: &PlainCache,
        value: &str,
        workspace: &str,
    ) -> Option<String> {
        let sealed = seal(crypto, slot(workspace), &rules(value))
            .await
            .expect("seal");
        open(crypto, plain, sealed.as_deref(), slot(workspace), workspace)
            .await
            .expect("open");
        sealed
    }

    /// A flush taken by one gateway makes every other forget the sessions of
    /// that vault it remembers as stopped, as the one that took it does, and
    /// only those. The memory is
    /// one per process, so this test puts in an entry of its own.
    #[tokio::test]
    async fn a_flush_through_one_process_makes_the_other_forget_stopped_sessions() {
        const TOKEN_ID: &str = "flush-signal-test-token-id";
        // A vault no other test flushes: the memory is one per process, and
        // the tests beside this one flush `ws1` on a bus of their own.
        const VAULT: &str = "flush-signal-memory-vault";
        let _memory = crate::connect::STOPPED_SESSIONS_IN_A_TEST.lock().await;
        let bus = InProcessBus::new();
        process(&bus);
        crate::connect::remember_stopped_in_a_test(TOKEN_ID, VAULT);

        bus.publish("org", "ws2").await;
        assert!(
            crate::connect::STOPPED_SESSIONS.contains_key(TOKEN_ID),
            "another vault's flush leaves it"
        );

        bus.publish("org", VAULT).await;

        assert!(!crate::connect::STOPPED_SESSIONS.contains_key(TOKEN_ID));
    }

    #[tokio::test]
    async fn a_flush_through_one_process_empties_the_other_for_that_workspace_only() {
        let crypto = crypto();
        let bus = InProcessBus::new();
        let a = process(&bus);
        let b = process(&bus);
        warm(&crypto, a, "a-ws1", "ws1").await;
        warm(&crypto, b, "b-ws1", "ws1").await;
        let kept = warm(&crypto, b, "b-ws2", "ws2").await;

        // What `flush_workspace_cache` does on process A: its own drop, then
        // the signal.
        a.drop_workspace("ws1");
        bus.publish("org", "ws1").await;

        assert!(a.is_empty());
        assert_eq!(b.len(), 1, "B dropped ws1 and kept ws2");
        // Negative control: the other workspace's blob is still a hit (an
        // open adds no entry).
        let before = b.len();
        open(&crypto, b, kept.as_deref(), slot("ws2"), "ws2")
            .await
            .expect("open");
        assert_eq!(b.len(), before, "ws2 was a hit, not a fresh open");
    }

    #[tokio::test]
    async fn a_refused_message_drops_nothing() {
        let crypto = crypto();
        let bus = InProcessBus::new();
        let b = process(&bus);
        warm(&crypto, b, "v", "ws1").await;
        for body in [
            r#"{"v":2,"org":"o","workspace":"ws1"}"#,
            r#"{"v":1,"org":"o","workspace":"ws1","extra":1}"#,
            r#"{"v":1,"workspace":"ws1"}"#,
        ] {
            bus.deliver(body);
        }
        assert_eq!(b.len(), 1);
    }

    #[tokio::test]
    async fn a_reopened_subscription_clears_the_whole_cache() {
        // It empties the memory of stopped sessions too, which a test
        // beside this one is reading.
        let _memory = crate::connect::STOPPED_SESSIONS_IN_A_TEST.lock().await;
        let crypto = crypto();
        let bus = InProcessBus::new();
        let b = process(&bus);
        warm(&crypto, b, "one", "ws1").await;
        warm(&crypto, b, "two", "ws2").await;
        bus.reconnect();
        assert!(b.is_empty());
    }
}
