//! Generic key-value cache with TTL.
//!
//! Two backends behind one trait, selected at startup by the composition
//! root (`wiring`):
//! the build's shared store when one is configured (`SHARED_STORE_URL`),
//! else an in-memory `DashMap` for single-instance deployments.
//!
//! All values are serialized to JSON — the `CacheStore` trait is
//! type-agnostic. Consumers use namespaced keys to avoid collisions
//! (e.g., `connect:v2:{org}:{workspace}:{agent}:{host}`).
//!
//! A key is never logged whole. Keys are built from ids only, but a key is
//! still the one place a caller's input reaches a log line from this layer,
//! so both stores log [`loggable_key`]: the namespace and a short hash.

pub mod flush;

use std::sync::Mutex;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use dashmap::DashMap;
use serde::de::DeserializeOwned;
use serde::Serialize;
use tracing::warn;

/// What a log line may say about a cache key: its namespace (the text before
/// the first `:`) and the first 12 hex digits of a SHA-256 of the whole key.
/// The hash tells two keys apart across log lines and says nothing about what
/// is in them. Both stores log this, never the key.
#[must_use]
pub fn loggable_key(key: &str) -> String {
    let namespace = key.split_once(':').map_or("", |(ns, _)| ns);
    let digest = ring::digest::digest(&ring::digest::SHA256, key.as_bytes());
    let short = hex::encode(&digest.as_ref()[..6]);
    format!("{namespace}:#{short}")
}

/// The store could not do what was asked: a shared store that is down or
/// refused the command. The store logs why.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StoreUnavailable;

impl std::fmt::Display for StoreUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the cache store could not be reached")
    }
}

impl std::error::Error for StoreUnavailable {}

/// Generic key-value cache with TTL.
///
/// Implementations must be `Send + Sync` for use in async contexts.
/// Values are serialized to JSON internally — callers work with
/// concrete types via serde.
///
/// Uses `async_trait` for dyn-compatibility (`Arc<dyn CacheStore>`).
#[async_trait]
pub trait CacheStore: Send + Sync {
    /// Get a value by key. Returns `None` on miss or expiry.
    async fn get_raw(&self, key: &str) -> Option<String>;

    /// [`get_raw`](Self::get_raw), telling a miss (`Ok(None)`) from a store
    /// that could not be read. A store that cannot fail keeps this default.
    async fn try_get_raw(&self, key: &str) -> Result<Option<String>, StoreUnavailable> {
        Ok(self.get_raw(key).await)
    }

    /// Set a raw string value with a TTL in seconds.
    async fn set_raw(&self, key: &str, value: &str, ttl_secs: u64);

    /// Delete a key.
    async fn del(&self, key: &str);

    /// [`del`](Self::del), saying when the store did not take it. A store
    /// that cannot fail keeps this default.
    async fn try_del(&self, key: &str) -> Result<(), StoreUnavailable> {
        self.del(key).await;
        Ok(())
    }

    /// Delete all keys matching a prefix.
    async fn del_by_prefix(&self, prefix: &str);

    /// Delete every key that starts with `head` and holds `part` anywhere
    /// after it: a family of keys with a segment that varies between the
    /// two, such as the connect cache's version before the ids it is fenced
    /// by. One pass over the store, whatever the segment holds.
    async fn del_by_parts(&self, head: &str, part: &str);

    /// Atomically increment a counter at `key`.
    /// Sets TTL only on first increment (new key / expired key).
    /// Returns the new count, or `None` on error (graceful fallback).
    async fn incr(&self, key: &str, ttl_secs: u64) -> Option<u64>;

    /// Atomically increment a counter at `key` by `amount`.
    /// Sets TTL only on first increment (new key).
    async fn incrby(&self, key: &str, amount: u64, ttl_secs: u64) -> Option<u64>;
}

/// A cached value as `T`. One that does not decode is a miss.
fn decode<T: DeserializeOwned>(key: &str, raw: &str) -> Option<T> {
    match serde_json::from_str(raw) {
        Ok(val) => Some(val),
        Err(e) => {
            // Never the error's text: serde quotes the input it choked
            // on, and the input is the cached value.
            warn!(
                key = %loggable_key(key),
                error = ?e.classify(),
                line = e.line(),
                column = e.column(),
                "cache deserialization failed, treating as miss"
            );
            None
        }
    }
}

/// Extension methods for typed get/set on any `CacheStore`.
impl dyn CacheStore + '_ {
    /// Get a typed value by key.
    pub async fn get<T: DeserializeOwned>(&self, key: &str) -> Option<T> {
        decode(key, &self.get_raw(key).await?)
    }

    /// Like `get`, but distinguishes a cache miss
    /// (`Ok(None)`) from a store that could not be read.
    pub async fn try_get<T: DeserializeOwned>(
        &self,
        key: &str,
    ) -> Result<Option<T>, StoreUnavailable> {
        Ok(self
            .try_get_raw(key)
            .await?
            .and_then(|raw| decode(key, &raw)))
    }

    /// Set a typed value with TTL.
    pub async fn set<T: Serialize>(&self, key: &str, value: &T, ttl_secs: u64) {
        match serde_json::to_string(value) {
            Ok(raw) => self.set_raw(key, &raw, ttl_secs).await,
            Err(e) => warn!(
                key = %loggable_key(key),
                error = ?e.classify(),
                "cache serialization failed, value not cached"
            ),
        }
    }
}

/// The in-memory cache store (single-instance deployments, unit tests).
///
/// Backend selection lives in the composition root (`wiring`): the build's
/// shared stores hook when it has one, else this store.
pub fn in_memory() -> std::sync::Arc<dyn CacheStore> {
    std::sync::Arc::new(InMemoryCacheStore::new())
}

// ── In-memory implementation ─────────────────────────────────────────────

struct CachedEntry {
    data: String,
    expires_at: Instant,
}

/// In-memory cache backed by `DashMap`. Used when no shared store is
/// configured (single-instance deployments).
///
/// An expired entry goes when it is read, and every write sweeps the rest
/// at most once per [`SWEEP_EVERY`]. The sweep matters because the keys hold
/// session ids: an agent session that has ended is never read again, so
/// without it each one would leave its entries here for the life of the
/// process.
struct InMemoryCacheStore {
    map: DashMap<String, CachedEntry>,
    last_sweep: Mutex<Instant>,
}

/// How often a write sweeps expired entries.
const SWEEP_EVERY: Duration = Duration::from_secs(60);

impl InMemoryCacheStore {
    pub fn new() -> Self {
        Self {
            map: DashMap::new(),
            last_sweep: Mutex::new(Instant::now()),
        }
    }

    /// Drop every expired entry, at most once per [`SWEEP_EVERY`].
    fn sweep_if_due(&self, now: Instant) {
        {
            let mut last = self
                .last_sweep
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if now.saturating_duration_since(*last) < SWEEP_EVERY {
                return;
            }
            *last = now;
        }
        self.map.retain(|_, entry| entry.expires_at > now);
    }
}

#[async_trait]
impl CacheStore for InMemoryCacheStore {
    async fn get_raw(&self, key: &str) -> Option<String> {
        let entry = self.map.get(key)?;
        if entry.expires_at > Instant::now() {
            Some(entry.data.clone())
        } else {
            drop(entry);
            self.map.remove(key);
            None
        }
    }

    async fn set_raw(&self, key: &str, value: &str, ttl_secs: u64) {
        let now = Instant::now();
        self.sweep_if_due(now);
        let expires_at = now
            .checked_add(Duration::from_secs(ttl_secs))
            .unwrap_or(now + Duration::from_secs(86_400 * 365));

        self.map.insert(
            key.to_string(),
            CachedEntry {
                data: value.to_string(),
                expires_at,
            },
        );
    }

    async fn del(&self, key: &str) {
        self.map.remove(key);
    }

    async fn del_by_prefix(&self, prefix: &str) {
        self.map.retain(|key, _| !key.starts_with(prefix));
    }

    async fn del_by_parts(&self, head: &str, part: &str) {
        self.map.retain(|key, _| {
            key.strip_prefix(head)
                .is_none_or(|rest| !rest.contains(part))
        });
    }

    async fn incr(&self, key: &str, ttl_secs: u64) -> Option<u64> {
        self.incrby(key, 1, ttl_secs).await
    }

    async fn incrby(&self, key: &str, amount: u64, ttl_secs: u64) -> Option<u64> {
        let now = Instant::now();
        self.sweep_if_due(now);
        let ttl = Duration::from_secs(ttl_secs);

        let mut entry = self.map.entry(key.to_string()).or_insert(CachedEntry {
            data: "0".to_string(),
            expires_at: now + ttl,
        });

        if entry.expires_at <= now {
            entry.data = "0".to_string();
            entry.expires_at = now + ttl;
        }

        let count: u64 = entry.data.parse().unwrap_or(0) + amount;
        entry.data = count.to_string();
        Some(count)
    }
}

// ── Tests ────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// A loggable key keeps the namespace, hides the rest, and tells keys
    /// apart.
    #[test]
    fn loggable_key_hides_all_but_the_namespace() {
        let a = loggable_key("connect:v2:org_1:ws_1:session_1:api.example.com");
        let b = loggable_key("connect:v2:org_1:ws_1:session_2:api.example.com");
        assert!(a.starts_with("connect:#"), "{a}");
        assert_eq!(a.len(), "connect:#".len() + 12);
        assert!(!a.contains("session_1") && !a.contains("org_1"), "{a}");
        assert_ne!(a, b);
        assert_eq!(
            a,
            loggable_key("connect:v2:org_1:ws_1:session_1:api.example.com")
        );
        assert!(loggable_key("no_namespace").starts_with(":#"));
    }

    /// Helper: create a store as `Arc<dyn CacheStore>` to test the dyn path.
    fn new_store() -> Arc<dyn CacheStore> {
        Arc::new(InMemoryCacheStore::new())
    }

    #[tokio::test]
    async fn get_returns_none_on_miss() {
        let store = new_store();
        let result: Option<String> = store.get("missing").await;
        assert!(result.is_none());
    }

    #[tokio::test]
    async fn set_and_get_round_trip() {
        let store = new_store();
        store.set("key1", &"hello", 60).await;
        let result: Option<String> = store.get("key1").await;
        assert_eq!(result.as_deref(), Some("hello"));
    }

    #[tokio::test]
    async fn get_returns_none_after_expiry() {
        let store = new_store();
        store.set("key1", &42u64, 0).await;
        // TTL=0 means already expired
        let result: Option<u64> = store.get("key1").await;
        assert!(result.is_none());
    }

    /// An entry nobody reads again (an ended session's) does not stay.
    #[tokio::test]
    async fn a_write_sweeps_expired_entries_nobody_reads() {
        let store = InMemoryCacheStore::new();
        store.set_raw("ended", "v", 0).await;
        store.set_raw("live", "v", 600).await;
        assert_eq!(store.map.len(), 2);
        // Not due yet: nothing is swept.
        store.sweep_if_due(Instant::now());
        assert_eq!(store.map.len(), 2);
        store.sweep_if_due(Instant::now() + SWEEP_EVERY);
        assert_eq!(store.map.len(), 1);
        assert!(store.map.contains_key("live"));
    }

    #[tokio::test]
    async fn del_removes_entry() {
        let store = new_store();
        store.set("key1", &"value", 60).await;
        store.del("key1").await;
        let result: Option<String> = store.get("key1").await;
        assert!(result.is_none());
    }

    #[tokio::test]
    async fn del_by_parts_removes_the_keys_holding_the_part_after_the_head() {
        let store = new_store();
        let keys = [
            "connect:v2:acc1:ws1:s:host",
            "connect:v1:acc1:ws1:s:host",
            "connect:v2:acc1:ws2:s:host",
            "connect:v2:acc2:ws1:s:host",
            "rate:acc1:ws1:",
        ];
        for key in keys {
            store.set(key, &"v", 60).await;
        }

        store.del_by_parts("connect:", ":acc1:ws1:").await;

        let mut left = Vec::new();
        for key in keys {
            if store.get::<String>(key).await.is_some() {
                left.push(key);
            }
        }
        assert_eq!(left, &keys[2..]);
    }

    #[tokio::test]
    async fn del_by_prefix_removes_matching_entries() {
        let store = new_store();
        store.set("connect:acc1:session1:host1", &"v1", 60).await;
        store.set("connect:acc1:session2:host2", &"v2", 60).await;
        store.set("connect:acc2:session3:host3", &"v3", 60).await;
        store.set("rate:rule1:tok1:123", &"1", 60).await;

        store.del_by_prefix("connect:acc1:").await;

        assert!(store
            .get::<String>("connect:acc1:session1:host1")
            .await
            .is_none());
        assert!(store
            .get::<String>("connect:acc1:session2:host2")
            .await
            .is_none());
        assert_eq!(
            store
                .get::<String>("connect:acc2:session3:host3")
                .await
                .as_deref(),
            Some("v3")
        );
        assert_eq!(
            store.get::<String>("rate:rule1:tok1:123").await.as_deref(),
            Some("1")
        );
    }

    #[tokio::test]
    async fn typed_round_trip() {
        #[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
        struct MyData {
            name: String,
            count: u32,
        }

        let store = new_store();
        let data = MyData {
            name: "test".to_string(),
            count: 42,
        };
        store.set("typed", &data, 60).await;
        let result: Option<MyData> = store.get("typed").await;
        assert_eq!(result, Some(data));
    }

    #[tokio::test]
    async fn incr_counts_up_and_incrby_adds() {
        let store = new_store();
        assert_eq!(store.incr("counter", 60).await, Some(1));
        assert_eq!(store.incr("counter", 60).await, Some(2));
        assert_eq!(store.incrby("counter", 5, 60).await, Some(7));
    }

    #[tokio::test]
    async fn incr_resets_after_expiry() {
        let store = new_store();
        // TTL=0 means the entry is already expired when the next incr runs.
        assert_eq!(store.incr("counter", 0).await, Some(1));
        assert_eq!(store.incr("counter", 60).await, Some(1));
    }
}
