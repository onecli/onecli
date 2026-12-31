//! Human-readable summaries of held requests for manual-approval cards.
//!
//! When a request matches a `manual_approval` policy rule, the gateway holds it
//! and asks a human to approve. Showing the raw request body is both useless and
//! dangerous: a Gmail "send" carries a multi-kilobyte base64 MIME blob (with
//! embedded image attachments), which is unreadable *and* large enough to break
//! downstream chat clients that render the approval card (e.g. Telegram's
//! 4096-char message limit, which fail-closes some consumers to a silent deny).
//!
//! This crate turns a (possibly truncated) request-body prefix into a compact,
//! structured [`ApprovalSummary`] — "Send email · To: a@b.com · Subject: …" —
//! plus a bounded plain-text rendering for consumers without a structured UI.
//!
//! # Adding an app summarizer
//!
//! Implement [`RequestSummarizer`] on a zero-sized struct in its own module in
//! this crate and register it in `summarizer`. Anything not matched
//! falls back to `generic::summarize`, which redacts secret-looking values
//! and hard-caps length. This mirrors the per-provider plugin pattern in
//! `apps`.
//!
//! A summarizer that names records by id (`AccountId: 001…`) also implements
//! [`RecordResolver`] and registers it in [`record_resolver`], so the gateway
//! can show those records by name and link them (see `records.rs`). A change
//! to an existing record its path names (a GitHub issue, a Drive file) leads
//! with a link to that record (see `record_links.rs`).

use std::borrow::Cow;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub mod mime;
mod record_links;
mod records;
mod redact;

mod bitbucket;
pub mod bulk;
mod change;
mod generic;
mod git;
mod github;
mod gmail;
mod google_calendar;
mod google_drive;
mod google_sheets;
mod graphql;
mod heyreach;
mod json_prefix;
mod nested;
mod onedrive;
/// What an approved request actually did (see `outcome.rs`).
pub mod outcome;
mod outlook_calendar;
mod outlook_mail;
mod salesforce;
mod twilio;
mod zendesk;
mod zoom;

pub use change::ChangeHint;
pub use records::{ContextField, CurrentRecord, RecordResolver, Subject};
use records::{Named, RecordRef, Target};
pub use redact::{is_sensitive_key, is_url_credential, mask_secrets, mask_urls};

// ── Limits ───────────────────────────────────────────────────────────────

/// Max length of any single detail value shown to the approver.
pub const MAX_VALUE_LEN: usize = 240;
/// Max length of a detail's label. Usually a short field name; a row that
/// names an item by its own name (a file being uploaded) stays bounded too.
pub(crate) const MAX_LABEL_LEN: usize = 120;
/// Max length of a rendered body / generic-fallback value.
pub const MAX_BODY_LEN: usize = 500;
/// Max length of the whole rendered text block (kept well under chat limits).
pub const MAX_RENDER_LEN: usize = 3000;
/// Max length of an email/message body shown (near-)verbatim on the card.
pub const MAX_SNIPPET_LEN: usize = 1800;
/// Max number of attachment filenames to enumerate.
pub const MAX_ATTACHMENTS: usize = 5;
/// Most body fields shown as rows before the rest collapse to "+N more".
pub(crate) const MAX_FIELD_ROWS: usize = 12;
/// How much of a held request's body the gateway reads for its card (a
/// whole-list change reads more, see [`reads_whole_body`]). A body this long
/// may have been cut, so a card never states it as the whole size. 16 KB is
/// enough to decode an email's RFC822 headers and first MIME part while
/// staying tiny next to a multi-megabyte attachment.
pub const BODY_PEEK: usize = 16 * 1024;

// ── Types ──────────────────────────────────────────────────────────────────

/// A structured, human-readable description of what a held request will do.
///
/// Serialized to the SDK as `summary` alongside the legacy `bodyPreview`.
/// Consumers with a structured UI render [`details`](Self::details); simpler
/// ones fall back to [`render_text`](Self::render_text).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApprovalSummary {
    /// Short action title, e.g. "Send email" or "Delete calendar event".
    pub action: String,
    /// What the request produces, when it has a familiar shape a card can
    /// preview (an email, a calendar event). `None`: plain label/value rows.
    /// Omitted from the wire when absent, so older consumers are unaffected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<SummaryKind>,
    /// Ordered key facts, e.g. `[("To","a@b.com"), ("Subject","Hi")]`.
    pub details: Vec<ApprovalDetail>,
    /// The rows that name a record by id, which the gateway may link and
    /// name before the card is stored. Gateway-internal: never serialized.
    #[serde(skip)]
    refs: Vec<RecordRef>,
    /// The record the action is about; [`finalize_title`] folds it into
    /// `action`. Gateway-internal: never serialized.
    ///
    /// [`finalize_title`]: ApprovalSummary::finalize_title
    #[serde(skip)]
    target: Option<Target>,
    /// The title split around the record it names, so a card can make the
    /// record the link ("Upload file to **Account Acme**"). `action` still
    /// carries the full plain title for text-only consumers. Omitted when the
    /// action names no record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<Subject>,
    /// A request that changes many records at once (one approval for the
    /// whole list): every record, its new values and, once the gateway has
    /// read them, its current ones. Omitted for single-record requests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bulk: Option<bulk::BulkChange>,
    /// Path record rows that a trusted linked record can replace. Also marks
    /// fallback cards for telemetry. Gateway-internal, never serialized.
    #[serde(skip)]
    fallback: Option<std::ops::Range<usize>>,
    /// Where the thing this request changes can be read as it stands, so
    /// the gateway can lead the card with before → after. Gateway-internal:
    /// never serialized; consumed by [`ApprovalSummary::apply_current`].
    #[serde(skip)]
    change: Option<ChangeHint>,
}

/// The familiar shape a request produces. The details keep their usual labels
/// (`To`, `Subject`, `Body` for an email; `Title`, `Start`, `End`, `Location`,
/// `Attendees` for an event); the kind only tells a card how to lay them out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SummaryKind {
    Email,
    Event,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApprovalDetail {
    pub label: String,
    pub value: String,
    /// The page of the record this row names. Only ever an `https://` URL
    /// the gateway built itself (never request text); omitted when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

impl ApprovalSummary {
    pub fn new(action: impl Into<String>) -> Self {
        Self {
            action: action.into(),
            kind: None,
            details: Vec::new(),
            refs: Vec::new(),
            target: None,
            subject: None,
            bulk: None,
            fallback: None,
            change: None,
        }
    }

    /// Whether the fallback built this card (no app summarizer knew the
    /// request).
    #[must_use]
    pub fn is_generic(&self) -> bool {
        self.fallback.is_some()
    }

    /// Mark what the request produces, so a card can preview it in that
    /// shape (an email as an email, an event as an event).
    #[must_use]
    pub fn with_kind(mut self, kind: SummaryKind) -> Self {
        self.kind = Some(kind);
        self
    }

    /// Push a one-line detail, clamped to [`MAX_VALUE_LEN`]. Line breaks read
    /// as spaces, so agent text cannot add a row to [`Self::render_text`].
    /// Empty values are dropped.
    pub fn push(&mut self, label: impl Into<String>, value: impl Into<String>) {
        let value = one_line(&value.into(), MAX_VALUE_LEN);
        self.push_clamped(label, value, MAX_VALUE_LEN);
    }

    /// Push a detail clamped to a caller-chosen max (e.g. a longer email body).
    pub fn push_clamped(&mut self, label: impl Into<String>, value: impl Into<String>, max: usize) {
        let value = clamp(value.into().trim(), max);
        if value.is_empty() {
            return;
        }
        self.details.push(ApprovalDetail {
            label: one_line(&label.into(), MAX_LABEL_LEN),
            value,
            url: None,
        });
    }

    /// Push a row naming a record by id, registered so the gateway can link
    /// it and show the record's name instead of the id.
    pub(crate) fn push_record(&mut self, label: impl Into<String>, object: &str, id: &str) {
        let shown = format!("{} · {id}", humanize_key(object));
        self.push_named(label, object, id, shown, Named::WithId);
    }

    /// Push a record row that reads `shown` until the gateway names the
    /// record, then as `named` says.
    pub(crate) fn push_named(
        &mut self,
        label: impl Into<String>,
        object: &str,
        id: &str,
        shown: impl Into<String>,
        named: Named,
    ) {
        self.refs.push(RecordRef {
            detail_index: self.details.len(),
            object: object.to_string(),
            id: id.to_string(),
            name: None,
            named,
        });
        self.details.push(ApprovalDetail {
            label: one_line(&label.into(), MAX_LABEL_LEN),
            value: clamp(&shown.into(), MAX_VALUE_LEN),
            url: None,
        });
    }

    /// Push body fields as rows, in `fields` order, capped at
    /// [`MAX_FIELD_ROWS`] with a closing "+N more fields" row. `row` pushes a
    /// field's row (or none), so each summarizer keeps its own labels and
    /// value rendering.
    pub(crate) fn push_fields<'a>(
        &mut self,
        fields: impl IntoIterator<Item = (&'a String, &'a Value)>,
        mut row: impl FnMut(&mut Self, &str, &Value),
    ) {
        let mut hidden = 0usize;
        let mut shown = 0usize;
        for (key, value) in fields {
            if shown == MAX_FIELD_ROWS {
                hidden += 1;
                continue;
            }
            let before = self.details.len();
            row(self, key, value);
            shown += self.details.len() - before;
        }
        if hidden > 0 {
            self.push("More", format!("+{hidden} more fields"));
        }
    }

    /// Mask what is secret in every text the card shows
    /// ([`redact::mask_text`]), whichever summarizer or read put it there.
    /// Runs once the rows are final and before [`Self::finalize_title`],
    /// which reads them.
    pub fn mask_texts(&mut self) {
        let cells = self
            .bulk
            .iter_mut()
            .flat_map(|b| &mut b.rows)
            .flat_map(|r| {
                let cells = r.new.iter_mut().chain(&mut r.old).chain(&mut r.context);
                cells.flatten().chain(&mut r.name)
            });
        let shown = std::iter::once(&mut self.action)
            .chain(
                self.details
                    .iter_mut()
                    .flat_map(|d| [&mut d.label, &mut d.value]),
            )
            .chain(self.refs.iter_mut().filter_map(|r| r.name.as_mut()))
            .chain(cells);
        for text in shown {
            if let Cow::Owned(masked) = redact::mask_text(text) {
                *text = masked;
            }
        }
    }

    /// Render to a compact plain-text block for consumers without a structured
    /// UI. Always bounded — safe to embed in a fixed-size chat message.
    pub fn render_text(&self) -> String {
        let mut out = self.action.clone();
        for d in &self.details {
            out.push('\n');
            out.push_str(&d.label);
            // Multi-line values (e.g. an email body) render block-style under the
            // label so the card mirrors how the message will actually be sent.
            if d.value.contains('\n') {
                out.push_str(":\n");
            } else {
                out.push_str(": ");
            }
            out.push_str(&d.value);
        }
        clamp(&out, MAX_RENDER_LEN)
    }
}

// ── Summarizer plugin ────────────────────────────────────────────────────────

/// The peeked, bounded request a summarizer inspects. All borrowed — summarizers
/// are pure, synchronous, and do no I/O.
pub struct SummaryRequest<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub content_type: Option<&'a str>,
    /// Bounded prefix of the request body (may be truncated mid-stream). `None`
    /// when the request had no body.
    pub body: Option<&'a [u8]>,
}

impl SummaryRequest<'_> {
    /// Uppercased HTTP method, for terse comparisons in summarizers.
    pub fn method_upper(&self) -> String {
        self.method.to_ascii_uppercase()
    }

    /// Request path with any query string removed.
    pub fn base_path(&self) -> &str {
        self.path.split('?').next().unwrap_or(self.path)
    }

    /// The first value of query parameter `key`, decoded. `None` when absent.
    pub fn query_param(&self, key: &str) -> Option<String> {
        let (_, query) = self.path.split_once('?')?;
        form_urlencoded::parse(query.as_bytes())
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
    }
}

/// A per-app summarizer. Implement on a zero-sized struct and register it in
/// `summarizer`. Return `None` to defer to the generic fallback (e.g. for an
/// endpoint this app doesn't recognize).
pub trait RequestSummarizer: Sync {
    fn summarize(&self, req: &SummaryRequest<'_>) -> Option<ApprovalSummary>;

    /// Describe the target of a deletion from a permitted read. Check that
    /// the answer names the requested id before adding any details.
    fn describe_deletion(&self, _card: &mut ApprovalSummary, _id: &str, _current: &Value) {}
}

static GITHUB: github::GitHub = github::GitHub;
static ONEDRIVE: onedrive::OneDrive = onedrive::OneDrive;
static GMAIL: gmail::Gmail = gmail::Gmail;
static GOOGLE_CALENDAR: google_calendar::GoogleCalendar = google_calendar::GoogleCalendar;
static HEYREACH: heyreach::HeyReach = heyreach::HeyReach;
static OUTLOOK_MAIL: outlook_mail::OutlookMail = outlook_mail::OutlookMail;
static OUTLOOK_CALENDAR: outlook_calendar::OutlookCalendar = outlook_calendar::OutlookCalendar;
static SALESFORCE: salesforce::Salesforce = salesforce::Salesforce;
static ZOOM: zoom::Zoom = zoom::Zoom;
static BITBUCKET: bitbucket::Bitbucket = bitbucket::Bitbucket;
static GOOGLE_SHEETS: google_sheets::GoogleSheets = google_sheets::GoogleSheets;
static GOOGLE_DRIVE: google_drive::GoogleDrive = google_drive::GoogleDrive;
static TWILIO: twilio::Twilio = twilio::Twilio;
static ZENDESK: zendesk::Zendesk = zendesk::Zendesk;

/// Resolve the summarizer for a OneCLI provider id. `None` for providers
/// without a dedicated summarizer — the caller falls back to the generic
/// rendering.
fn summarizer(provider: &str) -> Option<&'static dyn RequestSummarizer> {
    match provider {
        "github" | "github-app" => Some(&GITHUB),
        "microsoft-word" => Some(&ONEDRIVE),
        "gmail" => Some(&GMAIL),
        google_calendar::PROVIDER => Some(&GOOGLE_CALENDAR),
        "heyreach" => Some(&HEYREACH),
        "outlook-mail" => Some(&OUTLOOK_MAIL),
        "outlook-calendar" => Some(&OUTLOOK_CALENDAR),
        "salesforce" => Some(&SALESFORCE),
        "zoom" => Some(&ZOOM),
        "google-sheets" => Some(&GOOGLE_SHEETS),
        "google-drive" => Some(&GOOGLE_DRIVE),
        "twilio" => Some(&TWILIO),
        "zendesk" => Some(&ZENDESK),
        "bitbucket" => Some(&BITBUCKET),
        _ => None,
    }
}

/// Resolve the record resolver for a OneCLI provider id. `None` for providers
/// whose cards name no records: their cards are shown as summarized.
#[must_use]
pub fn record_resolver(provider: &str) -> Option<&'static dyn RecordResolver> {
    match provider {
        "heyreach" => Some(&HEYREACH),
        "salesforce" => Some(&SALESFORCE),
        "microsoft-word" => Some(&ONEDRIVE),
        "google-sheets" => Some(&GOOGLE_SHEETS),
        "google-drive" => Some(&GOOGLE_DRIVE),
        _ => None,
    }
}

/// Whether this request's card must read its body whole, up to the gateway's
/// bulk cap, instead of its usual short peek: a list of records (a
/// Salesforce sObject Collections write or Composite call: a card must never
/// summarize a cut list as the whole one) or a new Salesforce Flow version
/// (its metadata only compares with the active version when read whole).
/// Only for the app the request matched, never a guess from the path alone.
#[must_use]
pub fn reads_whole_body(provider: &str, method: &str, path: &str) -> bool {
    provider == "salesforce" && salesforce::reads_whole_body(method, path)
}

/// Whether this request may upload several files at once (a Salesforce
/// sObject Collections create, whose records may each carry a whole file
/// as base64), so its whole-body read needs room for megabytes. Only its
/// body says whether it really is one.
#[must_use]
pub fn may_upload_files(provider: &str, method: &str, path: &str) -> bool {
    provider == "salesforce" && salesforce::may_upload_files(method, path)
}

/// Build a human-readable summary for a held request.
///
/// `provider` is the OneCLI provider id (from `apps::provider_for_host_and_path`);
/// `body` is the peeked prefix of the request body (may be truncated). Always
/// returns a summary — unknown providers/endpoints fall back to a safe generic
/// rendering that redacts secrets and bounds length.
#[must_use]
pub fn summarize_request(
    provider: &str,
    method: &str,
    path: &str,
    content_type: Option<&str>,
    body: Option<&[u8]>,
) -> ApprovalSummary {
    let req = SummaryRequest {
        method,
        path,
        content_type,
        body,
    };
    // A git push/clone is binary on the wire for every host (GitHub, GitLab,
    // Bitbucket): say what it does, never dump the pack.
    git::summarize(&req)
        .or_else(|| summarizer(provider).and_then(|s| s.summarize(&req)))
        .unwrap_or_else(|| generic::summarize(&req))
}

// ── Shared helpers (used across submodules) ──────────────────────────────────

/// Truncate to at most `max` characters (not bytes), appending `…` when cut.
/// What is secret in a text to cut is masked first
/// ([`redact::mask_text`]): a URL cut in half no longer shows which part is
/// a credential.
pub fn clamp(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let s = redact::mask_text(s);
    if s.chars().count() <= max {
        return s.into_owned();
    }
    let kept: String = s.chars().take(max.saturating_sub(1)).collect();
    format!("{kept}…")
}

/// Parse a (possibly truncated) body as JSON; `None` on any error.
pub fn parse_json(b: &[u8]) -> Option<serde_json::Value> {
    serde_json::from_slice(b).ok()
}

/// A body parsed as a JSON object, if it is one.
fn json_object(b: &[u8]) -> Option<Map<String, Value>> {
    match parse_json(b)? {
        Value::Object(o) => Some(o),
        _ => None,
    }
}

/// A JSON key or API name as a sentence-case label: split `snake_case`,
/// `kebab-case` and `CamelCase`, keeping acronyms. `LeadSource` → "Lead
/// source", `first_name` → "First name", `SLAExpirationDate` → "SLA
/// expiration date".
fn humanize_key(key: &str) -> String {
    let mut words: Vec<String> = Vec::new();
    for part in key.split(['_', '-', ' ']).filter(|p| !p.is_empty()) {
        let chars: Vec<char> = part.chars().collect();
        let mut word = String::new();
        for (i, &c) in chars.iter().enumerate() {
            let boundary = i > 0
                && c.is_ascii_uppercase()
                && (!chars[i - 1].is_ascii_uppercase()
                    || chars.get(i + 1).is_some_and(|n| n.is_ascii_lowercase()));
            if boundary && !word.is_empty() {
                words.push(std::mem::take(&mut word));
            }
            word.push(c);
        }
        words.push(word);
    }
    if words.is_empty() {
        return key.to_string();
    }
    words
        .iter()
        .enumerate()
        .map(|(i, w)| {
            let acronym = w.len() > 1 && w.chars().all(|c| c.is_ascii_uppercase());
            if acronym {
                w.clone()
            } else if i == 0 {
                let mut cs = w.chars();
                cs.next()
                    .map(|f| {
                        f.to_uppercase()
                            .chain(cs.flat_map(char::to_lowercase))
                            .collect()
                    })
                    .unwrap_or_default()
            } else {
                w.to_lowercase()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// The last non-empty path segment, e.g. the id in `/messages/{id}`.
pub fn last_segment(path: &str) -> Option<&str> {
    path.rsplit('/').find(|s| !s.is_empty())
}

/// A byte count as a card shows it: "512 B", "12 KB", "3.4 MB", "2.1 GB".
fn human_size(bytes: usize) -> String {
    const KB: f64 = 1024.0;
    let b = bytes as f64;
    if b < KB {
        format!("{bytes} B")
    } else if b < KB * KB {
        format!("{:.0} KB", b / KB)
    } else if b < KB * KB * KB {
        format!("{:.1} MB", b / KB / KB)
    } else {
        format!("{:.1} GB", b / KB / KB / KB)
    }
}

/// A path segment as written before percent-encoding (`Sheet%201` →
/// `Sheet 1`). A segment that doesn't decode to UTF-8 is kept as sent.
fn decode_segment(s: &str) -> String {
    percent_encoding::percent_decode_str(s)
        .decode_utf8()
        .map_or_else(|_| s.to_string(), std::borrow::Cow::into_owned)
}

/// Agent-written text shown as a one-line label or cell: control characters
/// (a newline could forge a row in [`ApprovalSummary::render_text`]) and
/// whitespace runs read as one space, and the result is clamped to `max`.
fn one_line(s: &str, max: usize) -> String {
    let flat = s
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    clamp(&flat, max)
}

/// The non-empty path segment immediately before `suffix`, e.g. the id in
/// `/messages/{id}/trash` for suffix `/trash`.
pub fn path_segment_before<'a>(path: &'a str, suffix: &str) -> Option<&'a str> {
    path.strip_suffix(suffix)?
        .rsplit('/')
        .find(|s| !s.is_empty())
}

/// Comma-joined `emailAddress.address` values from a Microsoft Graph person array
/// (`toRecipients`, `ccRecipients`, `attendees`, …), capped at `limit`. `None`
/// when the field is absent or has no addresses. Shared by the Graph summarizers,
/// which all carry people in this `{ emailAddress: { address } }` shape.
fn email_addresses(value: &serde_json::Value, key: &str, limit: usize) -> Option<String> {
    let list: Vec<&str> = value
        .get(key)?
        .as_array()?
        .iter()
        .filter_map(|p| p.get("emailAddress")?.get("address")?.as_str())
        .take(limit)
        .collect();
    (!list.is_empty()).then(|| list.join(", "))
}

// ── Tests ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn detail<'a>(s: &'a ApprovalSummary, label: &str) -> Option<&'a str> {
        s.details
            .iter()
            .find(|d| d.label == label)
            .map(|d| d.value.as_str())
    }

    #[test]
    fn a_short_value_cannot_forge_a_row_in_the_text_card() {
        let event = br#"{"summary":"Lunch\nTo: ceo@example.com","location":"HQ\r\nWho: everyone"}"#;
        let s = summarize_request(
            "google-calendar",
            "POST",
            "/calendar/v3/calendars/primary/events",
            Some("application/json"),
            Some(event),
        );
        assert_eq!(detail(&s, "Title"), Some("Lunch To: ceo@example.com"));
        let text = s.render_text();
        assert!(!text.lines().any(|l| l.starts_with("To:")), "{text}");
        assert!(!text.lines().any(|l| l.starts_with("Who:")), "{text}");
    }

    #[test]
    fn render_text_is_always_bounded() {
        let mut s = ApprovalSummary::new("X".repeat(50));
        for i in 0..50 {
            s.push(format!("L{i}"), "y".repeat(500));
        }
        assert!(s.render_text().chars().count() <= MAX_RENDER_LEN);
    }

    #[test]
    fn unknown_provider_with_no_body_falls_back_to_generic() {
        let s = summarize_request("whatever", "DELETE", "/v1/resource/42", None, None);
        assert_eq!(s.action, "Delete resource");
        assert_eq!(detail(&s, "Resource"), Some("42"));
        assert!(s.is_generic());
        assert!(!summarize_request(
            "gmail",
            "POST",
            "/gmail/v1/users/me/messages/send",
            None,
            None
        )
        .is_generic());
    }

    #[test]
    fn clamp_counts_chars_not_bytes_and_marks_truncation() {
        assert_eq!(clamp("hello", 10), "hello");
        assert_eq!(clamp("hello", 3), "he…");
        // Multi-byte chars are counted as one each (no mid-codepoint cut).
        assert_eq!(clamp("☃☃☃☃", 2), "☃…");
        // A URL's credentials go before the cut, wherever it falls.
        let secret = "s3cr3t".repeat(50);
        let url = format!("postgres://ada:{secret}@db.example/app");
        assert_eq!(clamp(&url, 240), "postgres://ada:***@db.example/app");
        assert_eq!(clamp(&url, 20), "postgres://ada:***@…");
    }

    #[test]
    fn a_text_of_the_card_that_is_json_hides_its_secrets() {
        let mut s = ApprovalSummary::new("Send");
        s.push("Body", r#"{"password":"LIVE","n":1}"#);
        s.push("Subject", "[Note] https://x.test/?key=LIVE");
        s.push("Amount", "[500]");
        s.mask_texts();
        let shown: Vec<&str> = s.details.iter().map(|d| d.value.as_str()).collect();
        assert_eq!(
            shown,
            [
                r#"{"password":"***","n":1}"#,
                "[Note] https://x.test/?key=***",
                "[500]"
            ]
        );
    }

    #[test]
    fn render_text_blocks_multiline_values_under_the_label() {
        let mut s = ApprovalSummary::new("Send email");
        s.push("To", "a@b.com");
        s.push_clamped("Body", "line one\nline two", MAX_SNIPPET_LEN);
        let text = s.render_text();
        assert!(text.contains("To: a@b.com"));
        assert!(text.contains("Body:\nline one\nline two"));
    }

    #[test]
    fn humanize_key_reads_every_naming_style() {
        for (key, label) in [
            ("LeadSource", "Lead source"),
            ("first_name", "First name"),
            ("lastName", "Last name"),
            ("is-active", "Is active"),
            ("SLAExpirationDate", "SLA expiration date"),
            ("URL_path", "URL path"),
            ("api_key", "Api key"),
            ("k12", "K12"),
            ("Name", "Name"),
        ] {
            assert_eq!(humanize_key(key), label, "{key}");
        }
    }

    fn sf_record(object: &str, id: &str) -> ApprovalSummary {
        let mut s = ApprovalSummary::new(format!("Delete {object}"));
        s.push("Note", "kept");
        s.push_record(object, object, id);
        s.target = Some(Target::of(id, " ", None));
        s
    }

    #[test]
    fn records_link_name_and_title_once() {
        let id = "003fn00000Fa7bpAAB";
        let mut s = sf_record("Contact", id);
        s.link_refs(|id| Some(format!("https://org.test/{id}")));
        s.name_refs(|_| Some(" Dana Reyes "));
        s.finalize_title();
        assert_eq!(s.action, "Delete Contact Dana Reyes");
        assert_eq!(s.details[1].value, format!("Dana Reyes ({id})"));
        let subject = s.subject.clone().unwrap();
        assert_eq!(format!("{}{}", subject.lead, subject.record), s.action);
        assert_eq!(subject.verb, "Delete Contact");
        assert_eq!(subject.row, 1);
        assert_eq!(
            subject.url.as_deref(),
            Some(&*format!("https://org.test/{id}"))
        );
        // Once only: a second call never doubles the name.
        s.finalize_title();
        assert_eq!(s.action, "Delete Contact Dana Reyes");
    }

    /// A custom object has no prefix-based name read, but the current-values
    /// read can still name it for both the title and the record row.
    #[test]
    fn the_title_and_row_take_the_name_read_with_current_values() {
        let id = "a0BAA00000AbCdEFGH";
        let mut s = summarize_request(
            "salesforce",
            "PATCH",
            &format!("/services/data/v62.0/sobjects/Project__c/{id}"),
            Some("application/json"),
            Some(br#"{"Name":"New project"}"#),
        );
        s.bulk.as_mut().unwrap().rows[0].name = Some(" Current project ".into());
        s.name_refs_from_bulk();
        s.finalize_title();
        assert_eq!(s.action, "Update Project Current project");
        let subject = s.subject.as_ref().unwrap();
        assert_eq!(
            s.details[subject.row].value,
            format!("Current project ({id})")
        );
        assert!(s
            .render_text()
            .contains(&format!("Project: Current project ({id})")));
    }

    #[test]
    fn bulk_names_only_fill_missing_refs_of_the_same_type_and_id() {
        let id = "a0BAA00000AbCdEFGH";
        let original = summarize_request(
            "salesforce",
            "PATCH",
            &format!("/services/data/v62.0/sobjects/Project__c/{id}"),
            Some("application/json"),
            Some(br#"{"Name":"Next"}"#),
        );
        for (object, row_id, name, kind) in [
            ("Other__c", id, "Other", bulk::BulkKind::Update),
            (
                "Project__c",
                "a0BAA00000XyZaBAAA",
                "Other",
                bulk::BulkKind::Update,
            ),
            ("Project__c", id, "   ", bulk::BulkKind::Update),
            ("Project__c", id, "Request chosen", bulk::BulkKind::Create),
        ] {
            let mut s = original.clone();
            let b = s.bulk.as_mut().unwrap();
            b.object = object.into();
            b.kind = kind;
            b.rows[0].id = row_id.into();
            b.rows[0].name = Some(name.into());
            s.name_refs_from_bulk();
            s.finalize_title();
            assert_eq!(s.action, format!("Update Project {id}"));
        }
        let mut s = original;
        s.name_refs(|_| Some("Already resolved"));
        s.bulk.as_mut().unwrap().rows[0].name = Some("Fallback".into());
        s.name_refs_from_bulk();
        s.finalize_title();
        assert_eq!(s.action, "Update Project Already resolved");
    }

    #[test]
    fn an_unnamed_record_titles_by_id_and_a_blank_name_is_ignored() {
        let id = "003fn00000Fa7bpAAB";
        let mut s = sf_record("Contact", id);
        s.name_refs(|_| Some("   "));
        s.finalize_title();
        assert_eq!(s.action, format!("Delete Contact {id}"));
        assert_eq!(s.subject.unwrap().url, None);
    }

    #[test]
    fn the_title_stays_bounded_and_keeps_lead_plus_record() {
        let mut s = sf_record("Contact", "003fn00000Fa7bpAAB");
        let huge = "N".repeat(5_000);
        s.name_refs(|_| Some(&huge));
        s.finalize_title();
        assert!(s.action.chars().count() <= MAX_VALUE_LEN);
        let subject = s.subject.unwrap();
        assert_eq!(format!("{}{}", subject.lead, subject.record), s.action);
    }

    #[test]
    fn record_state_never_reaches_the_wire() {
        let mut s = sf_record("Contact", "003fn00000Fa7bpAAB");
        s.change = ChangeHint::same_path("PATCH", "/x/1", &serde_json::json!({"a": 1}));
        let wire = serde_json::to_value(&s).unwrap();
        assert!(wire.get("refs").is_none() && wire.get("target").is_none());
        assert!(
            wire.get("change").is_none(),
            "the read stays in the gateway"
        );
        assert!(wire.get("subject").is_none(), "no subject before the title");
        s.finalize_title();
        let wire = serde_json::to_value(&s).unwrap();
        assert_eq!(wire["subject"]["row"], 1);
    }
}
