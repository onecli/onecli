//! Gmail — manual-approval summaries.
//!
//! Send / draft-create carry a base64url RFC822 message in the JSON `raw` field;
//! we decode the peeked prefix and lift fields onto the card (never echoing the
//! base64): a thread indicator first when the send targets an existing thread,
//! then To/Cc/Bcc/Subject, attachments, and the body. Other actions (trash,
//! label edits, delete) summarize from the path and a small JSON body.
//!
//! Registered as the `"gmail"` summarizer in [`super::summarizer`].

use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use base64::Engine;
use serde::de::IgnoredAny;
use serde_json::Value;

use super::change::{safe_path, CurrentShape};
use super::json_prefix::{self, Cursor, Stop};
use super::{
    last_segment, mime, parse_json, path_segment_before, ApprovalSummary, ChangeHint,
    RequestSummarizer, SummaryKind, SummaryRequest, MAX_SNIPPET_LEN,
};

pub(super) struct Gmail;

impl RequestSummarizer for Gmail {
    fn summarize(&self, req: &SummaryRequest<'_>) -> Option<ApprovalSummary> {
        let m = req.method_upper();
        let base = req.base_path();

        // Send / draft-create carry a base64url RFC822 message in `raw`.
        let is_send = m == "POST" && base.ends_with("/messages/send");
        let is_draft_create = m == "POST" && base.ends_with("/drafts");
        if is_send || is_draft_create {
            let mut s = ApprovalSummary::new(if is_send {
                "Send email"
            } else {
                "Create draft"
            })
            .with_kind(SummaryKind::Email);
            // `threadId` sits alongside `raw` (top-level for a send, nested under
            // `message` for a draft); the substring scan finds it either way.
            let has_thread_id = req
                .body
                .and_then(|b| json_string_value_prefix(b, "threadId"))
                .is_some();
            if let Some(raw) = req.body.and_then(|b| json_string_value_prefix(b, "raw")) {
                populate_from_mime(&mut s, &mime::decode_b64_prefix(raw), has_thread_id);
            }
            if s.details.is_empty() {
                s.push("Note", "email contents not in preview");
            }
            return Some(s);
        }

        if m == "POST" && base.ends_with("/drafts/send") {
            return Some(send_draft(req));
        }

        if m == "POST" && base.ends_with("/trash") {
            let mut s = ApprovalSummary::new("Move message to trash");
            if let Some(id) = path_segment_before(base, "/trash") {
                s.push("Message", id);
            }
            return Some(s);
        }
        if m == "POST" && base.ends_with("/untrash") {
            let mut s = ApprovalSummary::new("Restore message from trash");
            if let Some(id) = path_segment_before(base, "/untrash") {
                s.push("Message", id);
            }
            return Some(s);
        }
        if m == "POST" && base.ends_with("/modify") {
            let mut s = ApprovalSummary::new("Modify message labels");
            if let Some(id) = path_segment_before(base, "/modify") {
                s.push("Message", id);
            }
            if let Some(v) = req.body.and_then(parse_json) {
                if let Some(add) = string_array(&v, "addLabelIds") {
                    s.push("Add labels", add);
                }
                if let Some(rm) = string_array(&v, "removeLabelIds") {
                    s.push("Remove labels", rm);
                }
            }
            return Some(s);
        }
        if m == "DELETE" {
            if base.contains("/drafts/") {
                let mut s = ApprovalSummary::new("Delete draft");
                if let Some(id) = last_segment(base) {
                    s.push("Draft", id);
                }
                return Some(s);
            }
            if base.contains("/messages/") {
                let mut s = ApprovalSummary::new("Delete message");
                if let Some(id) = last_segment(base) {
                    s.push("Message", id);
                }
                return Some(s);
            }
        }
        if m == "GET" {
            if base.ends_with("/profile") {
                return Some(ApprovalSummary::new("Read profile"));
            }
            if base.ends_with("/messages") {
                return Some(ApprovalSummary::new("List messages"));
            }
            if let Some(s) = read_draft_or_thread(req) {
                return Some(s);
            }
            if base.contains("/messages/") {
                let mut s = ApprovalSummary::new("Read email");
                if let Some(id) = last_segment(base) {
                    s.push("Message", id);
                }
                return Some(s);
            }
        }
        None
    }
}

/// Match the documented read endpoints exactly, retaining mailbox and search scope.
fn read_draft_or_thread(req: &SummaryRequest<'_>) -> Option<ApprovalSummary> {
    let path = req.base_path().trim_end_matches('/');
    let rest = path.strip_prefix("/gmail/v1/users/")?;
    let parts: Vec<&str> = rest.split('/').collect();
    let (user, action, target) = match parts.as_slice() {
        [user, "drafts"] => (*user, "List drafts", None),
        [user, "threads"] => (*user, "List email threads", None),
        [user, "drafts", id] if !id.is_empty() => (*user, "Read draft", Some(("Draft", *id))),
        [user, "threads", id] if !id.is_empty() => {
            (*user, "Read email thread", Some(("Thread", *id)))
        }
        _ => return None,
    };
    let mut s = ApprovalSummary::new(action);
    if user != "me" {
        s.push(
            "Mailbox",
            super::one_line(&super::decode_segment(user), super::MAX_VALUE_LEN),
        );
    }
    if let Some((label, id)) = target {
        s.push(
            label,
            super::one_line(&super::decode_segment(id), super::MAX_VALUE_LEN),
        );
    }
    for (key, label) in [
        ("q", "Search"),
        ("maxResults", "Page size"),
        ("includeSpamTrash", "Include spam and trash"),
        ("format", "Format"),
    ] {
        if let Some(value) = req.query_param(key) {
            s.push(label, super::one_line(&value, super::MAX_VALUE_LEN));
        }
    }
    if let Some((_, query)) = req.path.split_once('?') {
        let labels = form_urlencoded::parse(query.as_bytes())
            .filter(|(key, _)| key == "labelIds")
            .map(|(_, value)| super::one_line(&value, super::MAX_VALUE_LEN))
            .take(super::MAX_FIELD_ROWS)
            .collect::<Vec<_>>();
        if !labels.is_empty() {
            s.push("Labels (all required)", labels.join(", "));
        }
    }
    Some(s)
}

#[derive(Default)]
struct Draft<'a> {
    id: Option<String>,
    raw: Option<DraftMail<'a>>,
    has_thread_id: Option<bool>,
}

enum DraftMail<'a> {
    Whole(String),
    Prefix(&'a [u8]),
}

impl<'a> Draft<'a> {
    fn read(&mut self, body: &'a [u8]) -> json_prefix::Read<()> {
        let mut cur = Cursor::new(body);
        let mut fields = cur.enter(b'{')?;
        while cur.next(&mut fields)? {
            match cur.key()?.as_str() {
                "id" if self.id.is_none() => self.id = Some(cur.value()?),
                "message" if self.raw.is_none() => self.read_message(&mut cur)?,
                _ => return Err(Stop::Bad),
            }
        }
        cur.finish()
    }

    fn read_message(&mut self, cur: &mut Cursor<'a>) -> json_prefix::Read<()> {
        let mut fields = cur.enter(b'{')?;
        while cur.next(&mut fields)? {
            match cur.key()?.as_str() {
                "raw" if self.raw.is_none() => match cur.value() {
                    Ok(raw) => self.raw = Some(DraftMail::Whole(raw)),
                    Err(Stop::Cut) => {
                        self.raw = cur.open_string().map(|(raw, _)| DraftMail::Prefix(raw));
                        return Err(Stop::Cut);
                    }
                    Err(Stop::Bad) => return Err(Stop::Bad),
                },
                "threadId" if self.has_thread_id.is_none() => {
                    self.has_thread_id = Some(cur.value::<Option<String>>()?.is_some());
                }
                "threadId" | "raw" => return Err(Stop::Bad),
                _ => {
                    cur.value::<IgnoredAny>()?;
                }
            }
        }
        if self.raw.is_none() {
            return Err(Stop::Bad);
        }
        Ok(())
    }
}

fn send_draft(req: &SummaryRequest<'_>) -> ApprovalSummary {
    let mut s = ApprovalSummary::new("Send existing draft");
    let body = req.body.unwrap_or_default();
    let mut draft = Draft::default();
    let read = draft.read(body);
    let cut = read == Err(Stop::Cut) && body.len() == super::BODY_PEEK;
    match (draft.id, draft.raw) {
        (Some(id), None) if read.is_ok() => {
            s.push("Draft", &id);
            if body.len() < super::BODY_PEEK {
                s.change = stored_draft(req.base_path(), &id);
            }
            return s;
        }
        (id, Some(raw)) if cut || (read.is_ok() && id.is_some()) => {
            s.action = "Send updated draft".into();
            if let Some(id) = id {
                s.push("Draft", id);
            }
            let threaded = draft.has_thread_id.unwrap_or(false);
            match raw {
                DraftMail::Whole(raw) => show_draft_message(&mut s, &raw, threaded),
                DraftMail::Prefix(raw) => {
                    populate_from_mime(&mut s, &mime::decode_b64_prefix(raw), threaded)
                }
            }
        }
        _ => {}
    }
    if s.kind.is_none() {
        s.push("Note", "email contents not in preview");
    }
    s
}

fn stored_draft(base: &str, id: &str) -> Option<ChangeHint> {
    let user = base
        .strip_prefix("/gmail/v1/users/")?
        .strip_suffix("/drafts/send")?;
    let path = format!("/gmail/v1/users/{user}/drafts/{id}");
    let plain_id = !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
    (plain_id && !user.contains('/') && safe_path(&path)).then(|| ChangeHint {
        read_path: format!("{path}?format=raw"),
        shape: CurrentShape::GmailDraft,
    })
}

pub(super) fn show_stored_draft(s: &mut ApprovalSummary, body: &Value, current: &Value) {
    if !body["id"].is_string() || body["id"] != current["id"] {
        return;
    }
    if let Some(raw) = current["message"]["raw"].as_str() {
        // Gmail assigns a threadId even to a new draft. Only reply headers indicate a reply.
        show_draft_message(s, raw, false);
    }
}

fn show_draft_message(s: &mut ApprovalSummary, raw: &str, has_thread_id: bool) {
    const CONFIG: GeneralPurposeConfig =
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent);
    let mail = GeneralPurpose::new(&base64::alphabet::URL_SAFE, CONFIG)
        .decode(raw)
        .or_else(|_| GeneralPurpose::new(&base64::alphabet::STANDARD, CONFIG).decode(raw));
    if let Ok(mail) = mail {
        populate_from_mime(s, &mail, has_thread_id);
    }
}

/// Map a parsed RFC822 message onto the summary's detail fields. `has_thread_id`
/// is true when the send/draft request carried a Gmail `threadId`.
fn populate_from_mime(s: &mut ApprovalSummary, decoded: &[u8], has_thread_id: bool) {
    let before = s.details.len();
    let msg = mime::parse(decoded);
    // Thread context leads — it frames the recipients and body that follow. A
    // send is threaded when Gmail's `threadId` is set or the message carries a
    // reply header. The original thread title comes from the Subject line — the
    // summarizer does no I/O, so Gmail's stored subject isn't reachable.
    if has_thread_id || msg.is_reply {
        match msg
            .subject
            .as_deref()
            .map(mime::original_subject)
            .filter(|t| !t.is_empty())
        {
            Some(title) => s.push("Thread", format!("\"{title}\" (reply)")),
            None => s.push("Thread", "reply on an existing thread"),
        }
    }
    if let Some(to) = msg.to {
        s.push("To", to);
    }
    if let Some(cc) = msg.cc {
        s.push("Cc", cc);
    }
    if let Some(bcc) = msg.bcc {
        s.push("Bcc", bcc);
    }
    if let Some(subject) = msg.subject.as_deref() {
        s.push("Subject", subject);
    }
    if !msg.attachments.is_empty() {
        s.push("Attachments", msg.attachments.join(", "));
    } else if msg.has_attachments {
        s.push("Attachments", "yes (filenames not in preview)");
    }
    if let Some(body) = msg.body {
        s.push_clamped("Body", body, MAX_SNIPPET_LEN);
    }
    if s.details.len() > before {
        s.kind = Some(SummaryKind::Email);
    }
}

/// Extract the prefix of a JSON string value for `key` (`"key":"<prefix>"`),
/// tolerating a truncated body with no closing quote. Base64url/standard values
/// contain no `"`/`\`, so a scan to the next unescaped quote is sufficient.
fn json_string_value_prefix<'a>(body: &'a [u8], key: &str) -> Option<&'a [u8]> {
    let needle = format!("\"{key}\"");
    let mut i = find_sub(body, needle.as_bytes())? + needle.len();
    while i < body.len() && body[i].is_ascii_whitespace() {
        i += 1;
    }
    if body.get(i) != Some(&b':') {
        return None;
    }
    i += 1;
    while i < body.len() && body[i].is_ascii_whitespace() {
        i += 1;
    }
    if body.get(i) != Some(&b'"') {
        return None;
    }
    i += 1;
    let start = i;
    while i < body.len() && !(body[i] == b'"' && body[i - 1] != b'\\') {
        i += 1;
    }
    Some(&body[start..i])
}

fn find_sub(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Join the string elements of a JSON array field into a comma list, or `None`
/// when absent/empty. Used for Gmail's `addLabelIds` / `removeLabelIds`.
fn string_array(v: &serde_json::Value, key: &str) -> Option<String> {
    let items: Vec<&str> = v
        .get(key)?
        .as_array()?
        .iter()
        .filter_map(|x| x.as_str())
        .collect();
    (!items.is_empty()).then(|| items.join(", "))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    fn b64url(bytes: &[u8]) -> String {
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    }

    fn summarize(method: &str, path: &str, body: Option<&[u8]>) -> ApprovalSummary {
        // Route through the real entry point so the "gmail" registration is exercised.
        super::super::summarize_request("gmail", method, path, Some("application/json"), body)
    }

    fn detail<'a>(s: &'a ApprovalSummary, label: &str) -> Option<&'a str> {
        s.details
            .iter()
            .find(|d| d.label == label)
            .map(|d| d.value.as_str())
    }

    const MULTIPART_EMAIL: &str = "To: Lisa <lisa@example.com>\r\n\
Subject: Q3 report\r\n\
Content-Type: multipart/mixed; boundary=\"BOUND\"\r\n\
\r\n\
--BOUND\r\n\
Content-Type: text/plain; charset=\"UTF-8\"\r\n\
\r\n\
Hi Lisa, here is the screenshot you asked for.\r\n\
--BOUND\r\n\
Content-Type: image/png; name=\"screenshot.png\"\r\n\
Content-Disposition: attachment; filename=\"screenshot.png\"\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
iVBORw0KGgoAAAANSUhEUg==\r\n\
--BOUND--\r\n";

    #[test]
    fn send_with_image_decodes_to_readable_fields() {
        let body = format!("{{\"raw\":\"{}\"}}", b64url(MULTIPART_EMAIL.as_bytes()));
        let s = summarize(
            "POST",
            "/gmail/v1/users/me/messages/send",
            Some(body.as_bytes()),
        );
        assert_eq!(s.action, "Send email");
        assert_eq!(detail(&s, "To"), Some("Lisa <lisa@example.com>"));
        assert_eq!(detail(&s, "Subject"), Some("Q3 report"));
        assert_eq!(detail(&s, "Attachments"), Some("screenshot.png"));
        assert!(detail(&s, "Body").unwrap().contains("Hi Lisa"));
        // Never leaks the base64 blob.
        assert!(!s.render_text().contains("iVBORw0KGgo"));
    }

    #[test]
    fn send_with_truncated_raw_still_gets_headers() {
        // Encode only the header portion, then drop the closing JSON quote/brace
        // to simulate a body peeked mid-stream.
        let headers = "To: a@b.com\r\nSubject: Hello there\r\nContent-Type: text/plain\r\n\r\nbody";
        let body = format!("{{\"raw\":\"{}", b64url(headers.as_bytes()));
        let s = summarize(
            "POST",
            "/gmail/v1/users/me/messages/send",
            Some(body.as_bytes()),
        );
        assert_eq!(s.action, "Send email");
        assert_eq!(s.kind, Some(SummaryKind::Email));
        assert_eq!(detail(&s, "To"), Some("a@b.com"));
        assert_eq!(detail(&s, "Subject"), Some("Hello there"));
    }

    #[test]
    fn non_send_actions_carry_no_kind() {
        let s = super::super::summarize_request(
            "gmail",
            "POST",
            "/gmail/v1/users/me/messages/abc/trash",
            None,
            None,
        );
        assert_eq!(s.kind, None);
        // The kind is omitted from the wire when absent.
        assert!(serde_json::to_value(&s).unwrap().get("kind").is_none());
    }

    #[test]
    fn trash_uses_path_id_no_body() {
        let s = super::super::summarize_request(
            "gmail",
            "POST",
            "/gmail/v1/users/me/messages/18abc/trash",
            None,
            None,
        );
        assert_eq!(s.action, "Move message to trash");
        assert_eq!(detail(&s, "Message"), Some("18abc"));
    }

    #[test]
    fn body_preserves_line_breaks() {
        let mime = "To: a@b.com\r\nSubject: Hi\r\nContent-Type: text/plain; charset=\"UTF-8\"\r\n\r\nHey Jonathan,\r\n\r\nThis is a test.\r\n\r\nJonathan\r\n--\r\nSent via Nano\r\n";
        let body = format!("{{\"raw\":\"{}\"}}", b64url(mime.as_bytes()));
        let s = summarize(
            "POST",
            "/gmail/v1/users/me/messages/send",
            Some(body.as_bytes()),
        );
        let body_detail = detail(&s, "Body").unwrap();
        assert!(
            body_detail.contains("Hey Jonathan,\n\nThis is a test."),
            "newlines should be preserved, got: {body_detail:?}"
        );
        assert!(s.render_text().contains("Body:\nHey Jonathan,"));
    }

    #[test]
    fn get_messages_lists() {
        let s = super::super::summarize_request(
            "gmail",
            "GET",
            "/gmail/v1/users/me/messages",
            None,
            None,
        );
        assert_eq!(s.action, "List messages");
    }

    #[test]
    fn get_message_by_id_reads() {
        let s = super::super::summarize_request(
            "gmail",
            "GET",
            "/gmail/v1/users/me/messages/18abc",
            None,
            None,
        );
        assert_eq!(s.action, "Read email");
        assert_eq!(detail(&s, "Message"), Some("18abc"));
    }

    #[test]
    fn modify_labels_lists_add_and_remove() {
        let body = br#"{"addLabelIds":["IMPORTANT"],"removeLabelIds":["INBOX","UNREAD"]}"#;
        let s = summarize("POST", "/gmail/v1/users/me/messages/42/modify", Some(body));
        assert_eq!(s.action, "Modify message labels");
        assert_eq!(detail(&s, "Message"), Some("42"));
        assert_eq!(detail(&s, "Add labels"), Some("IMPORTANT"));
        assert_eq!(detail(&s, "Remove labels"), Some("INBOX, UNREAD"));
    }

    #[test]
    fn send_shows_bcc_recipients() {
        let mime = "To: a@b.com\r\nCc: c@b.com\r\nBcc: hidden@x.com\r\n\
Subject: Hi\r\nContent-Type: text/plain\r\n\r\nbody";
        let body = format!("{{\"raw\":\"{}\"}}", b64url(mime.as_bytes()));
        let s = summarize(
            "POST",
            "/gmail/v1/users/me/messages/send",
            Some(body.as_bytes()),
        );
        assert_eq!(detail(&s, "Bcc"), Some("hidden@x.com"));
    }

    #[test]
    fn send_reply_shows_thread_with_original_title() {
        let mime = "To: a@b.com\r\nSubject: Re: Q3 report\r\nIn-Reply-To: <prev@mail>\r\n\
Content-Type: text/plain\r\n\r\nthanks";
        let body = format!("{{\"raw\":\"{}\"}}", b64url(mime.as_bytes()));
        let s = summarize(
            "POST",
            "/gmail/v1/users/me/messages/send",
            Some(body.as_bytes()),
        );
        assert_eq!(detail(&s, "Thread"), Some("\"Q3 report\" (reply)"));
        // The literal Subject line is still shown verbatim alongside it.
        assert_eq!(detail(&s, "Subject"), Some("Re: Q3 report"));
    }

    #[test]
    fn thread_row_leads_when_threaded() {
        // When threaded, the Thread row sits first — directly under the action —
        // so the approver sees the thread context before To/Cc/Bcc/Subject.
        let mime = "To: a@b.com\r\nCc: c@b.com\r\nBcc: hidden@x.com\r\n\
Subject: Re: Q3 report\r\nIn-Reply-To: <prev@mail>\r\n\
Content-Type: text/plain\r\n\r\nthanks";
        let body = format!("{{\"raw\":\"{}\"}}", b64url(mime.as_bytes()));
        let s = summarize(
            "POST",
            "/gmail/v1/users/me/messages/send",
            Some(body.as_bytes()),
        );
        assert_eq!(s.details.first().map(|d| d.label.as_str()), Some("Thread"));
        // ...and it precedes every recipient/subject row.
        let pos = |label: &str| s.details.iter().position(|d| d.label == label).unwrap();
        assert!(pos("Thread") < pos("To"));
        assert!(pos("To") < pos("Subject"));
    }

    #[test]
    fn send_with_thread_id_shows_thread_even_without_reply_header() {
        // Fresh-looking Subject (no "Re:"), but threadId marks it as threaded.
        let mime = "To: a@b.com\r\nSubject: Q3 report\r\nContent-Type: text/plain\r\n\r\nmore";
        let body = format!(
            "{{\"raw\":\"{}\",\"threadId\":\"t123\"}}",
            b64url(mime.as_bytes())
        );
        let s = summarize(
            "POST",
            "/gmail/v1/users/me/messages/send",
            Some(body.as_bytes()),
        );
        assert_eq!(detail(&s, "Thread"), Some("\"Q3 report\" (reply)"));
    }

    #[test]
    fn send_without_thread_has_no_thread_row() {
        let mime = "To: a@b.com\r\nSubject: Fresh email\r\nContent-Type: text/plain\r\n\r\nhello";
        let body = format!("{{\"raw\":\"{}\"}}", b64url(mime.as_bytes()));
        let s = summarize(
            "POST",
            "/gmail/v1/users/me/messages/send",
            Some(body.as_bytes()),
        );
        assert_eq!(detail(&s, "Thread"), None);
    }

    #[test]
    fn threaded_without_subject_shows_indicator_only() {
        let mime = "To: a@b.com\r\nIn-Reply-To: <prev@mail>\r\n\
Content-Type: text/plain\r\n\r\nreply body";
        let body = format!("{{\"raw\":\"{}\"}}", b64url(mime.as_bytes()));
        let s = summarize(
            "POST",
            "/gmail/v1/users/me/messages/send",
            Some(body.as_bytes()),
        );
        assert_eq!(detail(&s, "Thread"), Some("reply on an existing thread"));
    }

    #[test]
    fn draft_create_finds_nested_thread_id() {
        // Draft-create nests the message under `message`; the flat substring scan
        // still finds both `raw` and `threadId`. The Subject has no "Re:" marker,
        // so only the threadId proves the draft targets an existing thread.
        let mime =
            "To: a@b.com\r\nSubject: Q3 report\r\nContent-Type: text/plain\r\n\r\ndraft body";
        let body = format!(
            "{{\"message\":{{\"raw\":\"{}\",\"threadId\":\"t1\"}}}}",
            b64url(mime.as_bytes())
        );
        let s = summarize("POST", "/gmail/v1/users/me/drafts", Some(body.as_bytes()));
        assert_eq!(s.action, "Create draft");
        assert_eq!(detail(&s, "Thread"), Some("\"Q3 report\" (reply)"));
    }

    #[test]
    fn new_reads_preserve_mailbox_search_and_format_without_matching_subresources() {
        let s = summarize("GET", "/gmail/v1/users/alex%40example.com/threads?q=is%3Aunread&maxResults=25&includeSpamTrash=true&labelIds=INBOX&labelIds=UNREAD", None);
        assert_eq!(s.action, "List email threads");
        assert_eq!(detail(&s, "Mailbox"), Some("alex@example.com"));
        assert_eq!(detail(&s, "Search"), Some("is:unread"));
        assert_eq!(detail(&s, "Page size"), Some("25"));
        assert_eq!(detail(&s, "Include spam and trash"), Some("true"));
        assert_eq!(detail(&s, "Labels (all required)"), Some("INBOX, UNREAD"));
        let s = summarize(
            "GET",
            "/gmail/v1/users/me/threads?q=from%3Aalex%0AFAKE%3Ayes",
            None,
        );
        assert!(!detail(&s, "Search").unwrap().contains('\n'));
        let s = summarize("GET", "/gmail/v1/users/me/drafts/r-1?format=raw", None);
        assert_eq!(detail(&s, "Format"), Some("raw"));
        assert!(!s.is_generic());
        for path in [
            "/other/threads/18f2",
            "/gmail/v1/users/me/threads/18f2/unknown",
            "/gmail/v1/users/me/drafts/r-1/unknown",
        ] {
            assert!(summarize("GET", path, None).is_generic(), "{path}");
        }
    }

    #[test]
    fn draft_and_thread_reads_are_named() {
        let s = summarize("GET", "/gmail/v1/users/me/drafts/r-1a13ea1bc", None);
        assert_eq!(s.action, "Read draft");
        assert_eq!(detail(&s, "Draft"), Some("r-1a13ea1bc"));
        let s = summarize("GET", "/gmail/v1/users/me/threads/18f2", None);
        assert_eq!(s.action, "Read email thread");
        assert_eq!(
            summarize("GET", "/gmail/v1/users/me/drafts", None).action,
            "List drafts"
        );
    }

    const DRAFT: &str = "To: lea@example.com\r\nSubject: Budget\r\n\r\nPlease review";

    #[test]
    fn draft_send_only_shows_a_matching_draft() {
        let path = "/gmail/v1/users/me/drafts/send?prettyPrint=false";
        let body = br#"{"id":"r-42"}"#;
        let mut s = summarize("POST", path, Some(body));
        assert_eq!(detail(&s, "Draft"), Some("r-42"));
        assert_eq!(
            s.change_hint().map(|h| h.read_path.as_str()),
            Some("/gmail/v1/users/me/drafts/r-42?format=raw")
        );
        let answer = |id: &str| {
            let raw = base64::engine::general_purpose::URL_SAFE.encode(DRAFT);
            format!(r#"{{"id":"{id}","message":{{"threadId":"t1","raw":"{raw}"}}}}"#)
        };
        for invalid in [
            answer("r-43"),
            r#"{"id":"r-42","message":{"raw":"!"}}"#.into(),
        ] {
            let mut other = s.clone();
            other.apply_current(body, invalid.as_bytes());
            assert_eq!(other.details, s.details);
            assert_eq!(other.kind, None);
        }
        s.apply_current(body, answer("r-42").as_bytes());
        assert_eq!(s.kind, Some(SummaryKind::Email));
        assert_eq!(detail(&s, "Body"), Some("Please review"));
        assert_eq!(detail(&s, "Thread"), None);
    }

    #[test]
    fn draft_send_skips_lookups_for_ambiguous_requests() {
        let send = "/gmail/v1/users/me/drafts/send";
        for (path, body) in [
            (send, r#"{"id":"r-42","id":"r-43"}"#),
            (send, r#"["r-42",null]"#),
            (send, r#"{"id":"r-42","message":null}"#),
            (send, r#"{"id":"r-42","message":{"threadId":"t1"}}"#),
            (send, r#"{"id":"r-42""#),
            (send, r#"{"id":"../r-42"}"#),
            (send, r#"{"id":""}"#),
            ("/gmail/v1/users/a/b/drafts/send", r#"{"id":"r-42"}"#),
            ("/gmail/v1/users/%2e%2e/drafts/send", r#"{"id":"r-42"}"#),
            ("/upload/gmail/v1/users/me/drafts/send", r#"{"id":"r-42"}"#),
        ] {
            let s = summarize("POST", path, Some(body.as_bytes()));
            assert!(s.change_hint().is_none(), "{path} {body}");
        }
    }

    #[test]
    fn draft_send_skips_a_lookup_when_the_body_might_be_truncated() {
        let mut peek = br#"{"id":"r-42"}"#.to_vec();
        peek.resize(super::super::BODY_PEEK, b' ');
        let s = summarize("POST", "/gmail/v1/users/me/drafts/send", Some(&peek));
        assert!(s.change_hint().is_none());
    }

    #[test]
    fn draft_send_previews_a_replacement_cut_mid_attachment() {
        let mail =
            MULTIPART_EMAIL.replace("iVBORw0KGgoAAAANSUhEUg==", &"A".repeat(crate::BODY_PEEK));
        let raw = b64url(mail.as_bytes());
        let body = format!(r#"{{"id":"r-42","message":{{"threadId":"t1","raw":"{raw}"}}}}"#);
        let peek = &body.as_bytes()[..crate::BODY_PEEK];
        let s = summarize("POST", "/gmail/v1/users/me/drafts/send", Some(peek));
        assert!(s.change_hint().is_none());
        assert_eq!(s.action, "Send updated draft");
        assert_eq!(s.kind, Some(SummaryKind::Email));
        assert_eq!(detail(&s, "Draft"), Some("r-42"));
        assert_eq!(detail(&s, "To"), Some("Lisa <lisa@example.com>"));
        assert_eq!(detail(&s, "Subject"), Some("Q3 report"));
        assert_eq!(detail(&s, "Attachments"), Some("screenshot.png"));
        assert_eq!(detail(&s, "Thread"), Some("\"Q3 report\" (reply)"));
    }

    #[test]
    fn draft_send_only_previews_message_raw_when_the_id_is_beyond_the_peek() {
        let raw = b64url(format!("{DRAFT}{}", "x".repeat(crate::BODY_PEEK)).as_bytes());
        let preview = |field: &str| {
            let body = format!(r#"{{"{field}":{{"raw":"{raw}"}},"id":"r-42"}}"#);
            let peek = &body.as_bytes()[..crate::BODY_PEEK];
            summarize("POST", "/gmail/v1/users/me/drafts/send", Some(peek))
        };
        let s = preview("message");
        assert_eq!(s.action, "Send updated draft");
        assert_eq!(detail(&s, "To"), Some("lea@example.com"));
        assert_eq!(detail(&s, "Draft"), None);
        assert!(s.change_hint().is_none());
        assert_eq!(detail(&preview("other"), "To"), None);
    }

    #[test]
    fn draft_send_keeps_the_last_bytes_when_only_the_json_braces_are_cut() {
        let raw = b64url(DRAFT.as_bytes());
        let body = format!(r#"{{"id":"r-42","message":{{"raw":"{raw}"}}}}"#);
        let padded = format!("{body:>width$}", width = crate::BODY_PEEK + 2);
        let peek = &padded.as_bytes()[..crate::BODY_PEEK];
        let s = summarize("POST", "/gmail/v1/users/me/drafts/send", Some(peek));
        assert_eq!(detail(&s, "Body"), Some("Please review"));
        assert!(s.change_hint().is_none());
    }

    #[test]
    fn draft_send_previews_the_replacement_without_reading_the_old_draft() {
        let raw = b64url(DRAFT.as_bytes());
        let path = "/gmail/v1/users/me/drafts/send";
        let body = format!(r#"{{"id":"r-42","message":{{"raw":"{raw}"}}}}"#);
        let s = summarize("POST", path, Some(body.as_bytes()));
        assert!(s.change_hint().is_none());
        assert_eq!(detail(&s, "To"), Some("lea@example.com"));
        assert_eq!(detail(&s, "Body"), Some("Please review"));

        let misplaced = format!(r#"{{"id":"r-42","raw":"{raw}"}}"#);
        let s = summarize("POST", path, Some(misplaced.as_bytes()));
        assert!(s.change_hint().is_none());
        assert_eq!(detail(&s, "To"), None);

        let unreadable = br#"{"id":"r-42","message":{"raw":"!"}}"#;
        let s = summarize("POST", path, Some(unreadable));
        assert!(s.change_hint().is_none());
        assert_eq!(s.action, "Send updated draft");
        assert_eq!(detail(&s, "Note"), Some("email contents not in preview"));
    }
}
