//! Injection rules in the shared cache, sealed.
//!
//! The shared cache (Redis on a multi-instance deployment) never holds a
//! plain credential. A cached entry carries its built injection rules as one
//! sealed blob: the rules' JSON encrypted with the gateway's own
//! [`CryptoService`], the same envelope the database uses. Opening a blob
//! goes through [`PlainCache`], a per-process memory cache keyed by the
//! blob's SHA-256, so each gateway process decrypts a given blob at most once
//! per [`PLAIN_TTL`].
//!
//! Each plain entry records its workspace, so a flush can drop a workspace's
//! plain entries in this process ([`plain_cache`]`().drop_workspace`).
//!
//! A blob is sealed for its slot ([`CacheSlot`]): the organization and the
//! full cache key it is stored under. Someone who can write to the shared
//! cache could otherwise copy one organization's blob into another's entry
//! (and set its token hash to a token they hold). Bound to the slot, the
//! copy opens under no other key, and the key is computed from the resolved
//! agent, so it fails closed. The plain cache records the slot too, so a
//! blob this process already opened is served only to the slot it opened
//! for.
//!
//! Every plain value here is a `Secret` (zeroized on drop). The JSON text
//! is held in `Zeroizing` on the way in and comes back as a `Secret` from
//! decrypt on the way out. One known limit: serde_json grows its output
//! buffer while writing, and a grown-out-of buffer is freed without a wipe.

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crypto::CryptoService;
use dashmap::DashMap;
use inject::InjectionRule;
use tracing::warn;
use zeroize::Zeroizing;

use super::cached_rules;

/// How long an opened blob stays in this process.
pub const PLAIN_TTL: Duration = Duration::from_secs(60);

/// At most this many opened blobs per process. A full cache stops adding
/// (the caller decrypts again next time) rather than grow.
pub const PLAIN_MAX_ENTRIES: usize = 10_000;

type BlobHash = [u8; 32];

struct PlainEntry {
    rules: Vec<InjectionRule>,
    workspace_id: String,
    /// The cache key the blob was opened for. A hit for any other key is a
    /// miss, so the plain cache never skips the owner check.
    cache_key: String,
    expires_at: Instant,
}

/// The per-process cache of opened blobs. Plain values live here and nowhere
/// shared. Every value is a [`inject::Secret`], so an entry is wiped when it
/// is dropped: on expiry, eviction, a workspace flush, or [`PlainCache::clear`].
///
/// Each entry records its workspace, and a flush drops by that field. One
/// map, no second index to keep in step: an insert racing a flush can never
/// leave an entry the flush cannot find.
pub struct PlainCache {
    entries: DashMap<BlobHash, PlainEntry>,
    ttl: Duration,
    max_entries: usize,
    /// When expired entries were last swept, so a value nobody reads again
    /// does not sit in memory past its TTL for the life of the process.
    last_sweep: Mutex<Instant>,
}

impl PlainCache {
    #[must_use]
    pub fn new(ttl: Duration, max_entries: usize) -> Self {
        Self {
            entries: DashMap::new(),
            ttl,
            max_entries,
            last_sweep: Mutex::new(Instant::now()),
        }
    }

    fn get(&self, hash: &BlobHash, cache_key: &str) -> Option<Vec<InjectionRule>> {
        let entry = self.entries.get(hash)?;
        if entry.expires_at > Instant::now() {
            return (entry.cache_key == cache_key).then(|| entry.rules.clone());
        }
        drop(entry);
        self.entries
            .remove_if(hash, |_, e| e.expires_at <= Instant::now());
        None
    }

    fn insert(
        &self,
        hash: BlobHash,
        workspace_id: &str,
        cache_key: &str,
        rules: Vec<InjectionRule>,
    ) {
        self.sweep_if_due();
        if self.entries.len() >= self.max_entries {
            self.purge_expired();
            if self.entries.len() >= self.max_entries {
                return;
            }
        }
        self.entries.insert(
            hash,
            PlainEntry {
                rules,
                workspace_id: workspace_id.to_string(),
                cache_key: cache_key.to_string(),
                expires_at: Instant::now() + self.ttl,
            },
        );
    }

    /// Sweep expired entries at most once per TTL.
    fn sweep_if_due(&self) {
        let due = {
            let mut last = self
                .last_sweep
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let due = last.elapsed() >= self.ttl;
            if due {
                *last = Instant::now();
            }
            due
        };
        if due {
            self.purge_expired();
        }
    }

    fn purge_expired(&self) {
        let now = Instant::now();
        self.entries.retain(|_, e| e.expires_at > now);
    }

    /// Drop every opened blob of one workspace in this process.
    pub fn drop_workspace(&self, workspace_id: &str) {
        self.entries.retain(|_, e| e.workspace_id != workspace_id);
    }

    /// Drop everything (the flush signal's subscription reopened).
    pub fn clear(&self) {
        self.entries.clear();
    }

    /// How many opened blobs this process holds.
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// This process's plain cache.
pub fn plain_cache() -> &'static PlainCache {
    static PLAIN: OnceLock<PlainCache> = OnceLock::new();
    PLAIN.get_or_init(|| PlainCache::new(PLAIN_TTL, PLAIN_MAX_ENTRIES))
}

fn blob_hash(sealed: &str) -> BlobHash {
    let digest = ring::digest::digest(&ring::digest::SHA256, sealed.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(digest.as_ref());
    out
}

/// Where a sealed blob is stored: the organization the key is for, and the
/// full cache key. Named fields, so the two strings cannot swap by position.
#[derive(Debug, Clone, Copy)]
pub struct CacheSlot<'a> {
    pub organization_id: &'a str,
    pub key: &'a str,
}

impl<'a> CacheSlot<'a> {
    /// The owner a blob in this slot is sealed for. The table and column are
    /// the frozen `gateway_cache` / `sealed`, and the row is the whole key.
    #[must_use]
    pub fn owner(&self) -> crypto::CiphertextOwner<'a> {
        crypto::owners::GATEWAY_CACHE.owner(self.organization_id, self.key)
    }
}

/// Seal rules for one cache slot. No rules seal to `None` (nothing to
/// encrypt). `Err` means the entry must not be cached at all. That includes
/// a slot whose owner is refused (an empty organization, or a key holding
/// `|`): such an entry is never cached, so it fails closed.
pub async fn seal(
    crypto: &CryptoService,
    slot: CacheSlot<'_>,
    rules: &[InjectionRule],
) -> anyhow::Result<Option<String>> {
    if rules.is_empty() {
        return Ok(None);
    }
    let json = Zeroizing::new(cached_rules::to_json(rules)?);
    Ok(Some(crypto.encrypt(&json, &slot.owner()).await?))
}

/// Open a sealed blob, from this process's plain cache when it holds it.
/// `None` blob = no rules. `Err` = the entry is unusable: treat it as a miss.
pub async fn open(
    crypto: &CryptoService,
    plain: &PlainCache,
    sealed: Option<&str>,
    slot: CacheSlot<'_>,
    workspace_id: &str,
) -> anyhow::Result<Vec<InjectionRule>> {
    let Some(sealed) = sealed else {
        return Ok(Vec::new());
    };
    let hash = blob_hash(sealed);
    if let Some(rules) = plain.get(&hash, slot.key) {
        return Ok(rules);
    }
    let json = crypto
        .decrypt(sealed, &slot.owner())
        .await
        .map_err(|_| anyhow::anyhow!("sealed rules did not decrypt"))?;
    // Never the serde error: it would quote the plain JSON it choked on.
    let rules = cached_rules::from_json(json.expose())
        .map_err(|_| anyhow::anyhow!("opened rules did not parse"))?;
    plain.insert(hash, workspace_id, slot.key, rules.clone());
    Ok(rules)
}

/// [`open`], logging a failure and reading it as a miss.
pub async fn open_or_miss(
    crypto: &CryptoService,
    sealed: Option<&str>,
    slot: CacheSlot<'_>,
    workspace_id: &str,
) -> Option<Vec<InjectionRule>> {
    match open(crypto, plain_cache(), sealed, slot, workspace_id).await {
        Ok(rules) => Some(rules),
        Err(e) => {
            // `open` words its errors itself: never a value.
            warn!(error = %e, "cached rules did not open, treating as miss");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use inject::Injection;

    fn crypto() -> CryptoService {
        CryptoService::from_base64_key("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=").expect("key")
    }

    /// The slot most tests seal for. The owner tests build their own.
    const SLOT: CacheSlot<'static> = CacheSlot {
        organization_id: "org_a",
        key: "connect:v3:org_a:ws_a:session_1:api.example.com",
    };

    /// A v2 value of `rules` for `owner`, under the key of [`crypto`] (32
    /// zero bytes), in the format `CryptoService` opens: `v2.<key id>.` and
    /// `iv || ciphertext || tag` sealed with the owner's additional data.
    /// `CryptoService` does not write v2 yet, so this is how a test gets a
    /// value that is bound to its owner.
    fn seal_v2(rules: &[InjectionRule], owner: &crypto::CiphertextOwner<'_>) -> String {
        use base64::Engine;
        use ring::aead;
        let key_bytes = [0u8; 32];
        let key = aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, &key_bytes).expect("key"),
        );
        let iv = [9u8; 12];
        let key_id = crypto::v2::local_key_id(&key_bytes);
        let aad = owner.aad(&key_id).expect("owner");
        let mut body = cached_rules::to_json(rules).expect("json").into_bytes();
        key.seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(iv),
            aead::Aad::from(aad.as_bytes()),
            &mut body,
        )
        .expect("seal");
        let mut out = iv.to_vec();
        out.extend_from_slice(&body);
        format!(
            "v2.{key_id}.{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(out)
        )
    }

    /// The owner a slot seals for is the key's organization and the whole
    /// key, under the frozen table and column.
    #[test]
    fn a_slot_owner_is_its_org_and_its_whole_key() {
        let owner = SLOT.owner();
        assert_eq!(
            owner.aad("l00000000").expect("owner"),
            "onecli:v2|key=l00000000|org=org_a|table=gateway_cache\
             |row=connect:v3:org_a:ws_a:session_1:api.example.com|col=sealed"
        );
    }

    /// A blob bound to slot A opens under A, and is a miss under another key
    /// of the same organization and under the same key of another
    /// organization: copied into another entry, it injects nothing.
    #[tokio::test]
    async fn a_blob_opens_only_in_the_slot_it_was_sealed_for() {
        let crypto = crypto();
        let blob = seal_v2(&rules("Bearer sk-org-a"), &SLOT.owner());
        let other_key = CacheSlot {
            organization_id: "org_a",
            key: "connect:v3:org_a:ws_a:session_2:api.example.com",
        };
        let other_org = CacheSlot {
            organization_id: "org_b",
            key: SLOT.key,
        };
        for slot in [other_key, other_org] {
            let plain = PlainCache::new(PLAIN_TTL, 10);
            let err = open(&crypto, &plain, Some(&blob), slot, "ws_b")
                .await
                .expect_err("another slot");
            assert_eq!(format!("{err:#}"), "sealed rules did not decrypt");
            assert!(plain.is_empty(), "a miss caches nothing");
        }
        let plain = PlainCache::new(PLAIN_TTL, 10);
        let opened = open(&crypto, &plain, Some(&blob), SLOT, "ws_a")
            .await
            .expect("its own slot");
        assert_eq!(opened, rules("Bearer sk-org-a"));
    }

    /// A blob this process already opened is served from the plain cache
    /// only to the slot it opened for. Any other slot decrypts again, and
    /// fails there for a v2 blob: the plain cache never skips the owner.
    #[tokio::test]
    async fn the_plain_cache_serves_a_blob_only_to_its_slot() {
        let crypto = crypto();
        let plain = PlainCache::new(PLAIN_TTL, 10);
        let blob = seal_v2(&rules("Bearer sk-org-a"), &SLOT.owner());
        open(&crypto, &plain, Some(&blob), SLOT, "ws_a")
            .await
            .expect("open");
        assert_eq!(plain.len(), 1);
        let other_org = CacheSlot {
            organization_id: "org_b",
            key: "connect:v3:org_b:ws_b:session_9:api.example.com",
        };
        assert!(open(&crypto, &plain, Some(&blob), other_org, "ws_b")
            .await
            .is_err());
    }

    /// A key holding `|` (or an empty organization) has no valid owner: the
    /// seal errors, so the caller caches nothing (fail closed).
    #[tokio::test]
    async fn a_slot_with_no_valid_owner_does_not_seal() {
        let crypto = crypto();
        for slot in [
            CacheSlot {
                organization_id: "org_a",
                key: "connect:v3:org_a:ws_a:session_1:evil|host",
            },
            CacheSlot {
                organization_id: "",
                key: SLOT.key,
            },
        ] {
            assert!(seal(&crypto, slot, &rules("v")).await.is_err());
        }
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

    #[tokio::test]
    async fn a_sealed_blob_holds_no_plain_value_and_opens_once() {
        let crypto = crypto();
        let plain = PlainCache::new(PLAIN_TTL, 10);
        let sealed = seal(&crypto, SLOT, &rules("Bearer sk-known-value"))
            .await
            .expect("seal")
            .expect("some");
        assert!(!sealed.contains("sk-known-value"));
        assert!(!sealed.contains("authorization"));

        let opened = open(&crypto, &plain, Some(&sealed), SLOT, "ws1")
            .await
            .expect("open");
        assert_eq!(opened, rules("Bearer sk-known-value"));
        assert_eq!(plain.len(), 1);
        // The second open is served by the plain cache.
        let again = open(&crypto, &plain, Some(&sealed), SLOT, "ws1")
            .await
            .expect("open");
        assert_eq!(again, opened);
        assert_eq!(plain.len(), 1);
    }

    #[tokio::test]
    async fn no_rules_seal_to_nothing() {
        let crypto = crypto();
        assert!(seal(&crypto, SLOT, &[]).await.expect("seal").is_none());
        let plain = PlainCache::new(PLAIN_TTL, 10);
        assert!(open(&crypto, &plain, None, SLOT, "ws")
            .await
            .expect("open")
            .is_empty());
    }

    #[tokio::test]
    async fn a_bad_blob_is_an_error_not_a_value() {
        let plain = PlainCache::new(PLAIN_TTL, 10);
        assert!(open(&crypto(), &plain, Some("not:a:blob"), SLOT, "ws")
            .await
            .is_err());
        assert!(plain.is_empty());
    }

    /// A blob that decrypts to JSON that is not rules fails with fixed
    /// wording. serde would quote the plain text it choked on, and that text
    /// is the credential.
    #[tokio::test]
    async fn a_parse_failure_never_carries_the_plain_value() {
        let crypto = crypto();
        let plain = PlainCache::new(PLAIN_TTL, 10);
        let sealed = crypto
            .encrypt(
                r#"{"not":"rules","v":"sk-plain-in-error"}"#,
                // Sealed for the slot, so it opens and the parse is reached.
                &SLOT.owner(),
            )
            .await
            .expect("encrypt");
        let err = open(&crypto, &plain, Some(&sealed), SLOT, "ws")
            .await
            .expect_err("not rules");
        let text = format!("{err:#}");
        assert_eq!(text, "opened rules did not parse");
        assert!(!text.contains("sk-plain-in-error"));
        assert!(plain.is_empty());
    }

    #[tokio::test]
    async fn drop_workspace_drops_only_that_workspace() {
        let crypto = crypto();
        let plain = PlainCache::new(PLAIN_TTL, 10);
        let a = seal(&crypto, SLOT, &rules("a")).await.expect("seal");
        let b = seal(&crypto, SLOT, &rules("b")).await.expect("seal");
        open(&crypto, &plain, a.as_deref(), SLOT, "ws_a")
            .await
            .expect("open");
        open(&crypto, &plain, b.as_deref(), SLOT, "ws_b")
            .await
            .expect("open");
        plain.drop_workspace("ws_a");
        assert_eq!(plain.len(), 1);
        assert!(plain
            .get(&blob_hash(b.as_deref().expect("b")), SLOT.key)
            .is_some());
        assert!(plain
            .get(&blob_hash(a.as_deref().expect("a")), SLOT.key)
            .is_none());
    }

    /// An expired entry nobody reads again is swept by a later insert, so a
    /// plain value never outlives its TTL by more than one TTL.
    #[tokio::test]
    async fn an_unread_expired_entry_is_swept() {
        let crypto = crypto();
        let plain = PlainCache::new(Duration::from_millis(20), 10);
        let a = seal(&crypto, SLOT, &rules("a")).await.expect("seal");
        open(&crypto, &plain, a.as_deref(), SLOT, "ws")
            .await
            .expect("open");
        tokio::time::sleep(Duration::from_millis(40)).await;
        let b = seal(&crypto, SLOT, &rules("b")).await.expect("seal");
        open(&crypto, &plain, b.as_deref(), SLOT, "ws")
            .await
            .expect("open");
        assert_eq!(plain.len(), 1, "the unread expired entry is gone");
    }

    /// A flush racing inserts never leaves an entry of the flushed workspace
    /// behind that was inserted before the flush started.
    #[test]
    fn drop_workspace_finds_every_entry_under_concurrent_inserts() {
        let plain = std::sync::Arc::new(PlainCache::new(PLAIN_TTL, 100_000));
        let writers: Vec<_> = (0u8..4)
            .map(|t| {
                let plain = std::sync::Arc::clone(&plain);
                std::thread::spawn(move || {
                    for i in 0u16..500 {
                        let mut hash = [0u8; 32];
                        hash[0] = t;
                        hash[1..3].copy_from_slice(&i.to_le_bytes());
                        plain.insert(
                            hash,
                            if i % 2 == 0 { "ws_a" } else { "ws_b" },
                            "k",
                            rules("v"),
                        );
                    }
                })
            })
            .collect();
        for w in writers {
            w.join().expect("writer");
        }
        plain.drop_workspace("ws_a");
        assert!(plain.entries.iter().all(|e| e.workspace_id == "ws_b"));
        assert_eq!(plain.len(), 1000);
    }

    #[tokio::test]
    async fn entries_expire_and_a_full_cache_stops_adding() {
        let crypto = crypto();
        let expired = PlainCache::new(Duration::ZERO, 10);
        let a = seal(&crypto, SLOT, &rules("a")).await.expect("seal");
        open(&crypto, &expired, a.as_deref(), SLOT, "ws")
            .await
            .expect("open");
        assert!(expired
            .get(&blob_hash(a.as_deref().expect("a")), SLOT.key)
            .is_none());
        assert!(expired.is_empty(), "an expired read drops the entry");

        let full = PlainCache::new(PLAIN_TTL, 1);
        let b = seal(&crypto, SLOT, &rules("b")).await.expect("seal");
        open(&crypto, &full, a.as_deref(), SLOT, "ws")
            .await
            .expect("open");
        let opened = open(&crypto, &full, b.as_deref(), SLOT, "ws")
            .await
            .expect("open");
        assert_eq!(
            opened,
            rules("b"),
            "a full cache still opens, it only stops adding"
        );
        assert_eq!(full.len(), 1);
    }
}
