//! The bad-credential throttle: repeated refusals from one client address
//! block that address for a while.
//!
//! Twenty refused proxy credentials in sixty seconds from one address block
//! it for five minutes. While blocked, every proxy request from it gets a
//! 429 with `Retry-After`, before any lookup, so a guesser costs the
//! database nothing. A good credential does not reset the count: a caller
//! that holds one good token cannot use it to hide guesses.
//!
//! What counts is a guess: a credential of another family, a session token
//! whose id or secret is wrong. No credential at all does not count
//! ([`Refusal::Missing`]): it is how a proxy client asks which credential
//! the proxy wants, and it is refused before any lookup. git asks so on
//! every connection, so counting it blocked an agent that ran twenty git
//! commands in a minute. The right token of a session that has stopped
//! does not count either ([`Refusal::Stopped`]). Sessions are short, and an
//! agent that calls on after its own ended is the ordinary case, not an
//! attack.
//!
//! The count is per gateway process, in memory. The map holds a bounded
//! number of addresses. When it is full, stale entries go first, then the
//! oldest. Losing an entry only lets a caller try again: the credential is
//! still checked on every request, so it never lets a bad one through.

use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use dashmap::DashMap;
use tracing::warn;

/// Refusals in one window that block the address.
pub const LIMIT: u32 = 20;
/// The window the refusals are counted in.
pub const WINDOW: Duration = Duration::from_secs(60);
/// How long a blocked address stays blocked.
pub const BLOCK: Duration = Duration::from_secs(5 * 60);
/// The most addresses the map holds.
pub const MAX_ADDRESSES: usize = 100_000;

/// Why a proxy credential was refused. Logged and counted, never sent in
/// the answer: every kind gets the same 407.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// No credential at all. Counted for the log, and never toward the
    /// block: a client that asks first and then sends its token (git does,
    /// through libcurl) is not guessing.
    Missing,
    /// A credential of a family that is never an agent's: a managing key,
    /// an auth key, an old workspace or organization key, anything else.
    WrongKind,
    /// A session token that did not check out: unknown or wrong secret.
    /// A guess, as far as the gateway can tell.
    Rejected,
    /// A session's own token (its id and secret check out) for a session
    /// that can no longer be used: ended, run out, its starter lost the
    /// vault, a broken profile link. Counted for the log, and never toward
    /// the block: it is not a guess, and an agent that keeps calling after
    /// its session stopped must not get every live session behind the same
    /// address refused.
    Stopped,
    /// The address was blocked, so nothing was checked.
    Throttled,
}

impl Refusal {
    pub const ALL: [Self; 5] = [
        Self::Missing,
        Self::WrongKind,
        Self::Rejected,
        Self::Stopped,
        Self::Throttled,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::WrongKind => "wrong_kind",
            Self::Rejected => "rejected",
            Self::Stopped => "stopped",
            Self::Throttled => "throttled",
        }
    }

    /// The kind for a credential the check refused, read from its family.
    pub fn of_token(token: &str) -> Self {
        use context::credentials::Family;
        match Family::of(token) {
            Family::Session => Self::Rejected,
            _ => Self::WrongKind,
        }
    }

    /// The kind for a refusal of the connect check: the right token of a
    /// stopped session is [`Self::Stopped`], anything else goes by family.
    pub fn of_refused(token: &str, refused: &crate::connect::ConnectError) -> Self {
        match refused {
            crate::connect::ConnectError::StoppedSession
            | crate::connect::ConnectError::PausedSession => Self::Stopped,
            _ => Self::of_token(token),
        }
    }

    fn index(self) -> usize {
        self as usize
    }
}

#[derive(Debug, Clone, Copy)]
struct Entry {
    window_start: Instant,
    count: u32,
    blocked_until: Option<Instant>,
}

impl Entry {
    fn stale(&self, now: Instant) -> bool {
        match self.blocked_until {
            Some(until) => now >= until,
            None => now.duration_since(self.window_start) >= WINDOW,
        }
    }
}

pub struct Throttle {
    entries: DashMap<IpAddr, Entry>,
    max_addresses: usize,
    refused: [AtomicU64; 5],
}

/// The one throttle of this gateway process.
pub static THROTTLE: LazyLock<Throttle> = LazyLock::new(|| Throttle::new(MAX_ADDRESSES));

impl Throttle {
    pub fn new(max_addresses: usize) -> Self {
        Self {
            entries: DashMap::new(),
            max_addresses,
            refused: Default::default(),
        }
    }

    /// The seconds left on the address's block, or `None` when it may go on.
    pub fn blocked(&self, ip: IpAddr, now: Instant) -> Option<u64> {
        let until = self.entries.get(&ip)?.blocked_until?;
        let left = until.checked_duration_since(now).filter(|d| !d.is_zero())?;
        Some(left.as_secs().max(1))
    }

    /// Count one refusal from `ip`. Logs the kind and the address, and
    /// blocks the address once it reaches the limit inside the window.
    pub fn refused(&self, ip: IpAddr, kind: Refusal, now: Instant) {
        self.count(kind);
        if matches!(
            kind,
            Refusal::Throttled | Refusal::Stopped | Refusal::Missing
        ) {
            return;
        }
        if !self.entries.contains_key(&ip) && self.entries.len() >= self.max_addresses {
            self.make_room(now);
        }
        let mut entry = self.entries.entry(ip).or_insert(Entry {
            window_start: now,
            count: 0,
            blocked_until: None,
        });
        if entry.stale(now) {
            *entry = Entry {
                window_start: now,
                count: 0,
                blocked_until: None,
            };
        }
        entry.count += 1;
        if entry.count >= LIMIT && entry.blocked_until.is_none() {
            entry.blocked_until = Some(now + BLOCK);
            warn!(
                client = %ip,
                refusals = entry.count,
                block_secs = BLOCK.as_secs(),
                "proxy credentials: address blocked after repeated refusals"
            );
        }
    }

    /// Refusals counted so far, by kind.
    pub fn refused_count(&self, kind: Refusal) -> u64 {
        self.refused[kind.index()].load(Ordering::Relaxed)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    fn count(&self, kind: Refusal) {
        let total = self.refused[kind.index()].fetch_add(1, Ordering::Relaxed) + 1;
        // The metric: one structured event per refusal, with the running
        // total for its kind, so a log pipeline can count and alert on it.
        warn!(
            metric = "proxy_credential_refused",
            kind = kind.as_str(),
            total,
            "proxy credential refused"
        );
    }

    /// Drop every stale entry. If that frees nothing, drop the oldest tenth,
    /// so a map kept full by fresh addresses pays for one scan per batch
    /// rather than one per address.
    fn make_room(&self, now: Instant) {
        self.entries.retain(|_, e| !e.stale(now));
        if self.entries.len() < self.max_addresses {
            return;
        }
        let mut by_age: Vec<(Instant, IpAddr)> = self
            .entries
            .iter()
            .map(|e| (e.value().window_start, *e.key()))
            .collect();
        let evict = (self.max_addresses / 10).max(1);
        if evict < by_age.len() {
            by_age.select_nth_unstable(evict - 1);
        }
        for (_, ip) in by_age.into_iter().take(evict) {
            self.entries.remove(&ip);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The right token of a stopped session is counted for the log and
    /// never blocks the address, however often it is sent. One guess more
    /// than the limit still does.
    #[test]
    fn a_stopped_sessions_own_token_never_blocks_the_address() {
        let t = Throttle::new(10);
        let now = Instant::now();
        for _ in 0..LIMIT * 5 {
            t.refused(ip(1), Refusal::Stopped, now);
        }
        assert_eq!(t.blocked(ip(1), now), None);
        assert_eq!(t.refused_count(Refusal::Stopped), u64::from(LIMIT * 5));
        assert!(t.is_empty());
        for _ in 0..LIMIT {
            t.refused(ip(1), Refusal::Rejected, now);
        }
        assert!(t.blocked(ip(1), now).is_some());
        assert_eq!(
            Refusal::of_refused("oc_agent_x", &crate::connect::ConnectError::StoppedSession),
            Refusal::Stopped
        );
        assert_eq!(
            Refusal::of_refused("oc_agent_x", &crate::connect::ConnectError::InvalidToken),
            Refusal::Rejected
        );
    }

    /// A request with no credential, as git's first one on each connection,
    /// is counted for the log and never blocks the address. Guesses still
    /// do, and asking first does not hide them.
    #[test]
    fn no_credential_never_blocks_the_address() {
        let t = Throttle::new(10);
        let now = Instant::now();
        for _ in 0..LIMIT * 5 {
            t.refused(ip(1), Refusal::Missing, now);
        }
        assert_eq!(t.blocked(ip(1), now), None);
        assert_eq!(t.refused_count(Refusal::Missing), u64::from(LIMIT * 5));
        assert!(t.is_empty());
        for _ in 0..LIMIT {
            t.refused(ip(1), Refusal::Missing, now);
            t.refused(ip(1), Refusal::WrongKind, now);
        }
        assert!(t.blocked(ip(1), now).is_some());
    }

    fn ip(last: u8) -> IpAddr {
        IpAddr::from([10, 0, 0, last])
    }

    #[test]
    fn twenty_refusals_in_the_window_block_for_five_minutes() {
        let t = Throttle::new(10);
        let start = Instant::now();
        for i in 0..LIMIT - 1 {
            t.refused(
                ip(1),
                Refusal::Rejected,
                start + Duration::from_secs(u64::from(i)),
            );
            assert_eq!(
                t.blocked(ip(1), start + Duration::from_secs(u64::from(i))),
                None
            );
        }
        let at = start + Duration::from_secs(30);
        t.refused(ip(1), Refusal::WrongKind, at);
        assert_eq!(t.blocked(ip(1), at), Some(BLOCK.as_secs()));
        // Another address is not blocked.
        assert_eq!(t.blocked(ip(2), at), None);
        // Still blocked a second before the end, free at the end.
        assert!(t
            .blocked(ip(1), at + BLOCK - Duration::from_secs(1))
            .is_some());
        assert_eq!(t.blocked(ip(1), at + BLOCK), None);
    }

    #[test]
    fn refusals_spread_past_the_window_never_block() {
        let t = Throttle::new(10);
        let start = Instant::now();
        // 19 in one window, then the window ends and the count starts over.
        for i in 0..LIMIT - 1 {
            t.refused(
                ip(1),
                Refusal::Rejected,
                start + Duration::from_secs(u64::from(i)),
            );
        }
        let later = start + WINDOW;
        for i in 0..LIMIT - 1 {
            let now = later + Duration::from_secs(u64::from(i));
            t.refused(ip(1), Refusal::Rejected, now);
            assert_eq!(t.blocked(ip(1), now), None);
        }
    }

    #[test]
    fn a_throttled_answer_is_counted_but_does_not_extend_the_block() {
        let t = Throttle::new(10);
        let start = Instant::now();
        for _ in 0..LIMIT {
            t.refused(ip(1), Refusal::Rejected, start);
        }
        let near_end = start + BLOCK - Duration::from_secs(1);
        t.refused(ip(1), Refusal::Throttled, near_end);
        assert_eq!(t.blocked(ip(1), start + BLOCK), None);
        assert_eq!(t.refused_count(Refusal::Throttled), 1);
        assert_eq!(t.refused_count(Refusal::Rejected), u64::from(LIMIT));
    }

    #[test]
    fn a_full_map_drops_stale_entries_then_the_oldest() {
        let t = Throttle::new(3);
        let start = Instant::now();
        t.refused(ip(1), Refusal::Rejected, start);
        t.refused(ip(2), Refusal::Rejected, start + Duration::from_secs(1));
        t.refused(ip(3), Refusal::Rejected, start + Duration::from_secs(2));
        // Full, nothing stale: the oldest (ip 1) goes.
        t.refused(ip(4), Refusal::Rejected, start + Duration::from_secs(3));
        assert_eq!(t.len(), 3);
        assert!(!t.entries.contains_key(&ip(1)));
        assert!(t.entries.contains_key(&ip(4)));
        // Later, all stale: one sweep empties the old ones.
        t.refused(
            ip(5),
            Refusal::Rejected,
            start + WINDOW + Duration::from_secs(10),
        );
        assert_eq!(t.len(), 1);
    }

    #[test]
    fn a_full_map_frees_a_tenth_at_once() {
        let t = Throttle::new(20);
        let start = Instant::now();
        for i in 0..20u8 {
            t.refused(
                ip(i),
                Refusal::Rejected,
                start + Duration::from_secs(u64::from(i)),
            );
        }
        t.refused(ip(20), Refusal::Rejected, start + Duration::from_secs(20));
        // A tenth (the two oldest) went, leaving room for the next one.
        assert_eq!(t.len(), 19);
        assert!(!t.entries.contains_key(&ip(0)));
        assert!(!t.entries.contains_key(&ip(1)));
        assert!(t.entries.contains_key(&ip(2)));
    }

    #[test]
    fn a_full_map_may_drop_a_blocked_address_which_only_lets_it_try_again() {
        let t = Throttle::new(2);
        let start = Instant::now();
        for _ in 0..LIMIT {
            t.refused(ip(1), Refusal::Rejected, start);
        }
        let later = start + WINDOW + Duration::from_secs(1);
        t.refused(ip(2), Refusal::Rejected, later);
        // Full: ip 1 is blocked, so not stale, but it is the oldest. The
        // bound wins over the block. The credential is still checked on
        // every request, so this never lets a bad one through.
        t.refused(ip(3), Refusal::Rejected, later);
        assert_eq!(t.len(), 2);
        assert_eq!(t.blocked(ip(1), later), None);
    }

    #[test]
    fn the_kind_comes_from_the_family() {
        assert_eq!(Refusal::of_token("oc_agent_x_y"), Refusal::Rejected);
        assert_eq!(Refusal::of_token("not-a-onecli-token"), Refusal::WrongKind);
        assert_eq!(Refusal::of_token("oc_key_x_y"), Refusal::WrongKind);
        assert_eq!(Refusal::of_token("oc_auth_x_y"), Refusal::WrongKind);
        assert_eq!(Refusal::of_token("oc_device_x_y"), Refusal::WrongKind);
        assert_eq!(Refusal::of_token("junk"), Refusal::WrongKind);
    }
}
