//! The flush signal: tells every gateway process that a workspace changed.
//!
//! The shared cache is flushed in place (one `del_by_prefix` reaches every
//! process that reads it). What it cannot reach is each process's own memory,
//! such as the opened rules of `proxy::connect::sealed`. So the process that
//! flushes also sends one id-only message, and every process that receives it
//! drops its own entries for that workspace.
//!
//! The message is `{"v":1,"org":"<org id>","workspace":"<workspace id>"}` and
//! nothing else: never a value, a token, a ciphertext or a key. A message of
//! any other shape is refused with a fixed log line, never its body.
//!
//! A single gateway has no signal ([`none`]): its own flush already drops its
//! own entries. A build that runs several gateways supplies a [`FlushSignal`]
//! through the composition root.

use std::sync::{Arc, Mutex, PoisonError};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

/// The channel the message travels on.
pub const CHANNEL: &str = "cache:flush";

/// The message's only version.
const VERSION: u32 = 1;

/// The whole message. Unknown keys are refused, so a later field can never be
/// read by an instance that does not know what it means.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FlushMessage {
    v: u32,
    pub org: String,
    pub workspace: String,
}

/// Why a message was refused. Carries no part of the body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    /// Not the message's JSON shape: a missing or extra key, or not JSON.
    Shape,
    /// The right shape with another version.
    Version,
    /// No workspace to drop.
    NoWorkspace,
}

impl FlushMessage {
    #[must_use]
    pub fn new(org: &str, workspace: &str) -> Self {
        Self {
            v: VERSION,
            org: org.to_string(),
            workspace: workspace.to_string(),
        }
    }

    /// The message as sent.
    ///
    /// # Errors
    /// Never in practice (two strings and a number always serialize).
    pub fn encode(&self) -> serde_json::Result<String> {
        serde_json::to_string(self)
    }

    /// Read a received message, refusing any other shape or version.
    ///
    /// # Errors
    /// [`Refused`], which names the reason and nothing of the body.
    pub fn decode(payload: &str) -> Result<Self, Refused> {
        let message: Self = serde_json::from_str(payload).map_err(|_| Refused::Shape)?;
        if message.v != VERSION {
            return Err(Refused::Version);
        }
        if message.workspace.is_empty() {
            return Err(Refused::NoWorkspace);
        }
        Ok(message)
    }
}

/// What a process does with the signal.
pub trait FlushHandler: Send + Sync {
    /// A message arrived (its raw body, not yet checked).
    fn on_message(&self, payload: &str);
    /// The subscription was (re)opened. Messages may have been missed while
    /// it was down, so everything held must go.
    fn on_reconnect(&self);
}

/// Sends the signal and delivers it to this process's handler.
#[async_trait]
pub trait FlushSignal: Send + Sync {
    /// Tell every process that `workspace` changed. Best effort: a lost
    /// message leaves an entry until its TTL, and a lost subscription clears
    /// everything when it comes back.
    async fn publish(&self, org: &str, workspace: &str);
    /// Start delivering received messages to `handler`, for the life of the
    /// process.
    fn subscribe(&self, handler: Arc<dyn FlushHandler>);
}

/// No signal: one gateway, whose own flush is the whole flush.
#[must_use]
pub fn none() -> Arc<dyn FlushSignal> {
    Arc::new(NoSignal)
}

struct NoSignal;

#[async_trait]
impl FlushSignal for NoSignal {
    async fn publish(&self, _org: &str, _workspace: &str) {}
    fn subscribe(&self, _handler: Arc<dyn FlushHandler>) {}
}

/// The in-memory twin of the channel: every subscribed handler of this bus
/// receives every message published on it, the publisher's own included.
/// For tests of several caches in one process.
#[derive(Default)]
pub struct InProcessBus {
    handlers: Mutex<Vec<Arc<dyn FlushHandler>>>,
}

impl InProcessBus {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    fn handlers(&self) -> Vec<Arc<dyn FlushHandler>> {
        self.handlers
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Deliver a raw body to every handler, as a subscriber would receive it.
    pub fn deliver(&self, payload: &str) {
        for handler in self.handlers() {
            handler.on_message(payload);
        }
    }

    /// Every handler's subscription comes back after a gap.
    pub fn reconnect(&self) {
        for handler in self.handlers() {
            handler.on_reconnect();
        }
    }
}

#[async_trait]
impl FlushSignal for InProcessBus {
    async fn publish(&self, org: &str, workspace: &str) {
        if let Ok(payload) = FlushMessage::new(org, workspace).encode() {
            self.deliver(&payload);
        }
    }

    fn subscribe(&self, handler: Arc<dyn FlushHandler>) {
        self.handlers
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(handler);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_message_is_exactly_the_version_and_two_ids() {
        let encoded = FlushMessage::new("org_1", "ws_1").encode().expect("encode");
        assert_eq!(encoded, r#"{"v":1,"org":"org_1","workspace":"ws_1"}"#);
        let value: serde_json::Value = serde_json::from_str(&encoded).expect("json");
        let mut keys: Vec<&str> = value
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["org", "v", "workspace"]);
    }

    #[test]
    fn a_sent_message_reads_back() {
        let sent = FlushMessage::new("org_1", "ws_1");
        let read = FlushMessage::decode(&sent.encode().expect("encode")).expect("decode");
        assert_eq!(read, sent);
    }

    #[test]
    fn another_version_is_refused() {
        let got = FlushMessage::decode(r#"{"v":2,"org":"o","workspace":"w"}"#);
        assert_eq!(got, Err(Refused::Version));
    }

    #[test]
    fn an_extra_key_is_refused() {
        let got = FlushMessage::decode(r#"{"v":1,"org":"o","workspace":"w","value":"sk-x"}"#);
        assert_eq!(got, Err(Refused::Shape));
    }

    #[test]
    fn a_missing_key_is_refused() {
        for body in [
            r#"{"v":1,"org":"o"}"#,
            r#"{"v":1,"workspace":"w"}"#,
            r#"{"org":"o","workspace":"w"}"#,
            "not json",
            "",
        ] {
            assert_eq!(FlushMessage::decode(body), Err(Refused::Shape), "{body}");
        }
    }

    #[test]
    fn an_empty_workspace_is_refused() {
        let got = FlushMessage::decode(r#"{"v":1,"org":"o","workspace":""}"#);
        assert_eq!(got, Err(Refused::NoWorkspace));
    }
}
