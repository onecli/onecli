//! What a build may add to telemetry: an observer that is told of each
//! flush window and of each approval a person decided. Without one, nothing
//! more happens than the crate's own sinks.

use std::sync::OnceLock;
use std::time::Duration;

use sqlx::PgPool;

use crate::core::RequestEvent;

/// A person approved or denied a call that waited for an answer.
#[derive(Debug, Clone, Copy)]
pub struct Decision<'a> {
    /// The id of the user who decided.
    pub user_id: &'a str,
    pub workspace_id: &'a str,
    /// The catalog app the call is for, when its card names one.
    pub app: Option<&'a str>,
    /// The host the call goes to. It may carry a port.
    pub host: &'a str,
    pub approved: bool,
    /// How long the call had waited when the person decided.
    pub waited: Duration,
}

/// An observer of what telemetry records.
///
/// `requests` is called by the flush loop, and by the request itself for one
/// the crate has no row for. `decision` is called by a request a person waits
/// on. So neither may wait: an implementation takes what it needs, hands it
/// to a task of its own, and returns.
#[async_trait::async_trait]
pub trait Observer: Send + Sync {
    /// Given the database once at startup, inside the runtime.
    fn start(&self, _pool: PgPool) {}

    /// One flush window, before the crate's own sinks, or one WebSocket
    /// upgrade the upstream refused, which the request log has no row for. A
    /// window's rows may not be written yet. It holds every event, also those
    /// the log does not keep.
    fn requests(&self, _window: &[RequestEvent]) {}

    /// A decision that was taken. One that came too late is not told.
    fn decision(&self, _decision: Decision<'_>) {}

    /// Told once at shutdown, after the last window, to finish what it still
    /// holds within `deadline`.
    async fn shutdown(&self, _deadline: Duration) {}
}

struct Nobody;
impl Observer for Nobody {}

static OBSERVER: OnceLock<Box<dyn Observer>> = OnceLock::new();
static NOBODY: Nobody = Nobody;

/// Install the build's observer. A second one is a startup-order bug: it
/// panics.
pub fn install(observer: Box<dyn Observer>) {
    assert!(
        OBSERVER.set(observer).is_ok(),
        "telemetry observer installed twice"
    );
}

/// The installed observer, or one that does nothing.
#[must_use]
pub fn observer() -> &'static dyn Observer {
    OBSERVER
        .get()
        .map_or(&NOBODY as &dyn Observer, |o| o.as_ref())
}
