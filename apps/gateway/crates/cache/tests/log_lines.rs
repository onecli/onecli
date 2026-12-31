//! What the cache writes to the log when a cached value no longer parses: the
//! namespace and a short hash of the key, the error kind, and never the key's
//! ids or any part of the value.

use std::io::Write;
use std::sync::{Arc, Mutex};

use tracing_subscriber::fmt::MakeWriter;

#[derive(Clone, Default)]
struct Capture(Arc<Mutex<Vec<u8>>>);

impl Write for Capture {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().expect("capture lock").extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for Capture {
    type Writer = Capture;
    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

#[tokio::test]
async fn a_failed_parse_logs_no_key_and_no_value() {
    let capture = Capture::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(capture.clone())
        .with_ansi(false)
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);

    let store = cache::in_memory();
    let key = "connect:v2:org_log:ws_log:session_log:api.example.com";
    // Stored as a string, read as a number: a parse failure quoting the value.
    store.set(key, &"sk-live-known-secret-value", 60).await;
    let read: Option<u64> = store.get(key).await;
    assert!(read.is_none());

    let out = String::from_utf8(capture.0.lock().expect("capture lock").clone()).expect("utf8 log");
    assert!(out.contains("cache deserialization failed"), "{out}");
    assert!(out.contains(&cache::loggable_key(key)), "{out}");
    for leaked in [
        "sk-live-known-secret-value",
        "org_log",
        "ws_log",
        "session_log",
        "api.example.com",
    ] {
        assert!(!out.contains(leaked), "log names {leaked}: {out}");
    }
}
