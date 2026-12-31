//! The gateway's own answers, in words git shows.
//!
//! git shows the body of a refused smart-HTTP request only when it is
//! `text/plain` (each line as `remote: …`), and it answers a 401 by asking
//! for a password, which an agent cannot give and a credential-free sandbox
//! does not have. The gateway's answers are JSON for every other client. So
//! for a git smart-HTTP request ([`common::git::smart_http`]), and only for
//! an answer the gateway wrote itself ([`GatewayAnswer`]), the same words
//! are sent the way git shows them:
//!
//! - a ref discovery (`GET …/info/refs`): as text, and a 401 as a 403;
//! - a pack request (`POST …/git-upload-pack` or `…/git-receive-pack`): git
//!   prints no body of a refused `POST`, only its status. So the words go in
//!   git's own protocol, in a `200`: an `ERR` line, which git prints as
//!   `remote error: …`, or, for a push whose commands the gateway read
//!   ([`HeldPush`]), the words as `remote: …` lines and each ref rejected,
//!   as a server's hook rejects one.
//!
//! The upstream's answers, and every other request (Git LFS reads JSON),
//! pass as they are.

use std::time::Duration;

use common::git::{push_commands, put_pkt_line, smart_http, PackService, FLUSH_PKT};
use futures_util::StreamExt;
use http_body_util::{BodyDataStream, BodyExt, Either, Full};
use hyper::body::Bytes;
use hyper::header::{HeaderValue, CONTENT_LENGTH, CONTENT_TYPE, WWW_AUTHENTICATE};
use hyper::http::response::Parts;
use hyper::{Response, StatusCode};
use serde_json::Value;

use crate::connect::SERVICE_ID_HEADER;
use crate::response::{own_answer_bytes, ForwardBody, GatewayAnswer};

/// Said when an answer cannot be read back.
const REFUSED: &str = "OneCLI refused this request.";

/// The most characters of the message on one line. git puts `remote: ` in
/// front and the gateway `OneCLI: `, so a line fits 80 columns.
const LINE_WIDTH: usize = 64;

/// Why each ref of a refused push was not updated, as git shows it:
/// `! [remote rejected] main -> main (refused by OneCLI)`.
const REF_REFUSED: &str = "refused by OneCLI";

/// The sideband a push asked for, which carries the words and the report:
/// band 1 the report, band 2 lines git prints as `remote: …`, band 3 a
/// fatal error.
const BAND_REPORT: u8 = 1;
const BAND_MESSAGE: u8 = 2;
const BAND_ERROR: u8 = 3;

/// The most a packet of the old `side-band` carries; `side-band-64k`
/// carries a full pkt-line.
const SIDE_BAND_PAYLOAD: usize = 996;

/// How much of a refused request's body the gateway reads before it
/// answers, and for how long. git reads the answer only once it has sent
/// the whole pack: answered sooner, it sees the connection close and none
/// of the words.
const MAX_DRAIN_BYTES: usize = 256 * 1024 * 1024;
const DRAIN_TIMEOUT: Duration = Duration::from_secs(30);

/// A push the gateway held, as its request body began: the refs it updates
/// and how it asked to be answered. Kept on a refusal of it
/// ([`refuse_held`]) so git is told why in its own protocol.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeldPush {
    refs: Vec<String>,
    /// The most each sideband packet carries, when the push asked for one.
    side_band: Option<usize>,
    report_status: bool,
}

impl HeldPush {
    /// The push whose request body begins with `body`, for a push's pack
    /// request that names its commands there.
    #[must_use]
    pub fn of(method: &str, path: &str, body: &[u8]) -> Option<Self> {
        let git = smart_http(method, path)?;
        if git.discovery || git.service != PackService::ReceivePack {
            return None;
        }
        let push = push_commands(body);
        if push.commands.is_empty() {
            return None;
        }
        let side_band = if push.asks_for("side-band-64k") {
            Some(common::git::MAX_PKT_PAYLOAD)
        } else if push.asks_for("side-band") {
            Some(SIDE_BAND_PAYLOAD)
        } else {
            None
        };
        Some(Self {
            refs: push.commands.iter().map(|c| plain(c.name)).collect(),
            side_band,
            report_status: push.asks_for("report-status") || push.asks_for("report-status-v2"),
        })
    }

    /// The push's answer: the words, then every ref rejected.
    fn answer(&self, lines: &[String]) -> Vec<u8> {
        let Some(max) = self.side_band else {
            return err_line(lines);
        };
        let mut out = Vec::new();
        if !self.report_status {
            put_band(&mut out, max, BAND_ERROR, joined(lines).as_bytes());
            return out;
        }
        for line in lines {
            put_band(&mut out, max, BAND_MESSAGE, format!("{line}\n").as_bytes());
        }
        let mut report = Vec::new();
        put_pkt_line(&mut report, b"unpack ok\n");
        for name in &self.refs {
            put_pkt_line(&mut report, format!("ng {name} {REF_REFUSED}\n").as_bytes());
        }
        report.extend_from_slice(FLUSH_PKT);
        put_band(&mut out, max, BAND_REPORT, &report);
        out.extend_from_slice(FLUSH_PKT);
        out
    }
}

/// `resp`, the refusal of a held request whose unread rest is `body`. For a
/// push ([`HeldPush`]), the rest of its pack is read first ([`drain`]), and
/// the push rides on the answer for [`readable`].
pub async fn refuse_held<B>(
    push: Option<&HeldPush>,
    body: reqwest::Body,
    resp: Response<B>,
) -> Response<B> {
    match push {
        Some(_) => refuse_unread(push, body, resp).await,
        None => resp,
    }
}

/// `resp`, the answer of a request that stops the moment it comes in, whose
/// unread rest is `body`: an upload, a push. The rest is read first
/// ([`drain`]), whatever sent it. Its client is still sending, and one that
/// reads its answer only after it sent everything would see the connection
/// close and none of the answer. A push ([`HeldPush`]) rides on the answer
/// for [`readable`].
pub async fn refuse_unread<B>(
    push: Option<&HeldPush>,
    body: reqwest::Body,
    mut resp: Response<B>,
) -> Response<B> {
    drain(body).await;
    if let Some(push) = push {
        resp.extensions_mut().insert(push.clone());
    }
    resp
}

/// Read the rest of a request's `body` and drop it, up to `MAX_DRAIN_BYTES`
/// or `DRAIN_TIMEOUT`.
async fn drain(body: reqwest::Body) {
    let rest = async {
        let mut stream = BodyDataStream::new(body);
        let mut read = 0usize;
        while read < MAX_DRAIN_BYTES {
            match stream.next().await {
                Some(Ok(chunk)) => read += chunk.len(),
                Some(Err(_)) | None => break,
            }
        }
    };
    let _ = tokio::time::timeout(DRAIN_TIMEOUT, rest).await;
}

/// `data` on sideband `band`, in packets of at most `max` bytes.
fn put_band(out: &mut Vec<u8>, max: usize, band: u8, data: &[u8]) {
    for chunk in data.chunks(max - 1) {
        let mut payload = Vec::with_capacity(chunk.len() + 1);
        payload.push(band);
        payload.extend_from_slice(chunk);
        put_pkt_line(out, &payload);
    }
}

/// The words as one `ERR` line, which git prints as `remote error: …`.
fn err_line(lines: &[String]) -> Vec<u8> {
    let mut out = Vec::new();
    put_pkt_line(&mut out, format!("ERR {}", lines.join("\n")).as_bytes());
    out
}

/// The words as text, a line each.
fn joined(lines: &[String]) -> String {
    lines.iter().map(|line| format!("{line}\n")).collect()
}

/// `resp`, put in words git shows when it is the gateway's own answer to a
/// git smart-HTTP request (see the module's notes). `remote` gives the start
/// of the URL git used, as `https://github.com/` ([`remote_url`]). It is
/// called only for such an answer, so other requests build nothing.
pub async fn readable<S>(
    method: &str,
    path: &str,
    remote: impl FnOnce() -> String,
    resp: Response<ForwardBody<S>>,
) -> Response<ForwardBody<S>> {
    if !applies(method, path, &resp) {
        return resp;
    }
    let (parts, body) = resp.into_parts();
    let Either::Left(full) = body else {
        return Response::from_parts(parts, body);
    };
    let json = match full.collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(never) => match never {},
    };
    let (parts, answer) = for_git(method, path, &remote(), parts, &json);
    Response::from_parts(parts, Either::Left(Full::new(Bytes::from(answer))))
}

/// [`readable`] for a response with an `axum` body (the plain-HTTP proxy
/// and the address form).
pub async fn readable_axum(
    method: &str,
    path: &str,
    remote: impl FnOnce() -> String,
    resp: Response<axum::body::Body>,
) -> Response<axum::body::Body> {
    if !applies(method, path, &resp) {
        return resp;
    }
    let (parts, body) = resp.into_parts();
    let json = own_answer_bytes(body).await;
    let (parts, answer) = for_git(method, path, &remote(), parts, &json);
    Response::from_parts(parts, axum::body::Body::from(answer))
}

/// The start of the URL git uses for a request to `authority` over
/// `scheme`, with no default port: `https://github.com/`.
#[must_use]
pub fn remote_url(scheme: &str, authority: &str) -> String {
    let default_port = if scheme == "https" { ":443" } else { ":80" };
    let authority = authority.strip_suffix(default_port).unwrap_or(authority);
    format!("{scheme}://{authority}/")
}

fn applies<B>(method: &str, path: &str, resp: &Response<B>) -> bool {
    resp.extensions().get::<GatewayAnswer>().is_some() && smart_http(method, path).is_some()
}

/// The head and body git is sent for an answer whose JSON body is `json`.
fn for_git(
    method: &str,
    path: &str,
    remote: &str,
    mut parts: Parts,
    json: &[u8],
) -> (Parts, Vec<u8>) {
    let lines = words(json, remote);
    parts.headers.remove(CONTENT_LENGTH);
    parts.headers.remove(WWW_AUTHENTICATE);
    let pack = smart_http(method, path).filter(|git| !git.discovery);
    let in_protocol = match (
        pack.map(|git| git.service),
        parts.extensions.get::<HeldPush>(),
    ) {
        (Some(PackService::UploadPack), _) => {
            Some(("application/x-git-upload-pack-result", err_line(&lines)))
        }
        (Some(PackService::ReceivePack), Some(push)) => {
            Some(("application/x-git-receive-pack-result", push.answer(&lines)))
        }
        // A push whose commands were not read: how it asked to be answered
        // is not known, so git is told only the status.
        _ => None,
    };
    let (content_type, body) = match in_protocol {
        Some(answer) => {
            parts.status = StatusCode::OK;
            answer
        }
        None => {
            if parts.status == StatusCode::UNAUTHORIZED {
                parts.status = StatusCode::FORBIDDEN;
            }
            ("text/plain; charset=utf-8", joined(&lines).into_bytes())
        }
    };
    parts
        .headers
        .insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    (parts, body)
}

/// The answer's words, a line each with no newline: its message, any link
/// it gives, and, when it lists the services to choose from, each of them
/// and how git names one. The message is broken between words into lines
/// that fit a terminal ([`LINE_WIDTH`]).
///
/// The pin git is told to send is scoped to `remote`, the URL git used. A
/// pin git sends everywhere also reaches the host Git LFS keeps files on,
/// which no service serves, so that upload or download would be refused.
fn words(json: &[u8], remote: &str) -> Vec<String> {
    let answer: Value = serde_json::from_slice(json).unwrap_or_default();
    let message = answer
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or(REFUSED);
    let mut lines = wrap(message);
    if let Some(fields) = answer.as_object() {
        lines.extend(
            fields
                .iter()
                .filter(|(name, _)| *name == "url" || name.ends_with("_url"))
                .filter_map(|(_, url)| url.as_str())
                .filter(|url| !message.contains(url))
                .map(str::to_string),
        );
    }
    let services = answer
        .get("services")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if !services.is_empty() {
        lines.push("The services of this agent session that serve it:".to_string());
        lines.extend(services.iter().map(service_line));
        lines.push("Name one for git with:".to_string());
        lines.push(format!(
            "  git -c http.{remote}.extraHeader=\"{SERVICE_ID_HEADER}: <id>\" …"
        ));
    }
    lines
        .iter()
        .map(|line| format!("OneCLI: {}", plain(line)))
        .collect()
}

/// `text` in lines of at most [`LINE_WIDTH`] characters, broken between
/// words. A longer word, such as a link, is a line of its own.
fn wrap(text: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut line = String::new();
    let mut width = 0;
    for word in text.split_whitespace() {
        let len = word.chars().count();
        if width > 0 && width + 1 + len > LINE_WIDTH {
            lines.push(std::mem::take(&mut line));
            width = 0;
        }
        if width > 0 {
            line.push(' ');
            width += 1;
        }
        line.push_str(word);
        width += len;
    }
    if width > 0 || lines.is_empty() {
        lines.push(line);
    }
    lines
}

/// One service to choose from: its id, then its app and its label.
fn service_line(service: &Value) -> String {
    let field = |name| service.get(name).and_then(Value::as_str);
    let id = field("id").unwrap_or_default();
    let app = field("display_name")
        .or_else(|| field("provider"))
        .unwrap_or_default();
    match field("label") {
        Some(label) => format!("  {id}  {app}: {label}"),
        None => format!("  {id}  {app}"),
    }
}

/// `line` with every control character as a space: a label is a person's
/// text, and it reaches a terminal.
fn plain(line: &str) -> String {
    line.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::ServiceChoice;
    use crate::response::test_support::TestBody;
    use approval::hold::Rejection;

    const CLONE: &str = "/acme/app.git/info/refs?service=git-upload-pack";
    const REMOTE: &str = "https://github.com/";

    fn remote() -> String {
        REMOTE.to_owned()
    }

    fn choice(id: &str, provider: &str, label: Option<&str>) -> ServiceChoice {
        ServiceChoice::for_connection(id, provider, label.map(str::to_string))
    }

    async fn text(resp: Response<TestBody>) -> (StatusCode, String, String) {
        let status = resp.status();
        let kind = resp.headers()[CONTENT_TYPE].to_str().unwrap().to_string();
        let Either::Left(full) = resp.into_body() else {
            panic!("a gateway answer is a full body");
        };
        let bytes = full.collect().await.unwrap().to_bytes();
        (status, kind, String::from_utf8(bytes.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn multiple_services_lists_each_and_says_how_git_names_one() {
        let resp: Response<TestBody> = crate::response::multiple_services(&[
            choice("svc-app", "github-app", Some("acme")),
            choice("svc-me", "github", Some("octo\u{1b}[31m")),
        ]);
        let (status, kind, body) = text(readable("GET", CLONE, remote, resp).await).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(kind, "text/plain; charset=utf-8");
        assert!(
            body.starts_with("OneCLI: Nothing was sent: more than one service"),
            "{body}"
        );
        assert!(
            body.contains("OneCLI:   svc-app  GitHub App: acme\n"),
            "{body}"
        );
        assert!(
            body.contains("OneCLI:   svc-me  GitHub: octo [31m\n"),
            "{body}"
        );
        // Scoped to the URL git used, so Git LFS's file host is not sent it.
        assert!(
            body.contains(
                "OneCLI: Name one for git with:\n\
                 OneCLI:   git -c http.https://github.com/.extraHeader=\"x-onecli-service-id: <id>\" …\n"
            ),
            "{body}"
        );
        assert!(body.lines().all(|l| l.starts_with("OneCLI: ")), "{body}");
    }

    #[test]
    fn the_remote_is_the_url_git_used_with_no_default_port() {
        assert_eq!(remote_url("https", "github.com:443"), "https://github.com/");
        assert_eq!(remote_url("https", "github.com"), "https://github.com/");
        assert_eq!(remote_url("http", "git.local:80"), "http://git.local/");
        assert_eq!(
            remote_url("https", "git.example.com:8443"),
            "https://git.example.com:8443/"
        );
    }

    #[tokio::test]
    async fn a_401_is_a_403_so_git_does_not_ask_for_a_password() {
        let resp: Response<TestBody> = crate::response::session_over();
        let resp = readable("GET", CLONE, remote, resp).await;
        assert!(resp.headers().get(WWW_AUTHENTICATE).is_none());
        let (status, kind, body) = text(resp).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(kind, "text/plain; charset=utf-8");
        assert!(
            body.starts_with("OneCLI: This agent session has ended"),
            "{body}"
        );
    }

    /// A push git 2.x makes: one command, then the capabilities.
    fn push_body(caps: &str) -> Vec<u8> {
        let mut body = Vec::new();
        put_pkt_line(
            &mut body,
            format!(
                "{} {} refs/heads/main\0{caps}",
                "0".repeat(40),
                "a".repeat(40)
            )
            .as_bytes(),
        );
        body.extend_from_slice(b"0000PACK");
        body
    }

    fn denied() -> Response<TestBody> {
        crate::response::manual_approval_denied("ap-1", Rejection::Declined)
    }

    /// The JSON a refusal carries before git's form of it.
    async fn denial_json() -> Vec<u8> {
        let Either::Left(full) = denied().into_body() else {
            panic!("a gateway answer is a full body");
        };
        full.collect().await.unwrap().to_bytes().to_vec()
    }

    #[tokio::test]
    async fn a_refused_clone_pack_is_an_err_line_git_prints() {
        let (status, kind, body) =
            text(readable("POST", "/acme/app.git/git-upload-pack", remote, denied()).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(kind, "application/x-git-upload-pack-result");
        let len = usize::from_str_radix(&body[..4], 16).unwrap();
        assert_eq!(len, body.len(), "{body}");
        assert!(body[4..].starts_with("ERR OneCLI: "), "{body}");
    }

    #[tokio::test]
    async fn a_refused_push_says_why_and_rejects_each_ref() {
        const PUSH: &str = "/acme/app.git/git-receive-pack";
        let push = HeldPush::of(
            "POST",
            PUSH,
            &push_body("report-status-v2 side-band-64k quiet"),
        );
        assert!(push.is_some());
        let resp = refuse_held(push.as_ref(), reqwest::Body::from("PACK rest"), denied()).await;
        let (status, kind, body) = text(readable("POST", PUSH, remote, resp).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(kind, "application/x-git-receive-pack-result");
        let mut expected = Vec::new();
        for line in words(&denial_json().await, REMOTE) {
            put_pkt_line(&mut expected, format!("\u{2}{line}\n").as_bytes());
        }
        let mut report = Vec::new();
        put_pkt_line(&mut report, b"unpack ok\n");
        put_pkt_line(&mut report, b"ng refs/heads/main refused by OneCLI\n");
        report.extend_from_slice(FLUSH_PKT);
        let mut band = vec![BAND_REPORT];
        band.extend_from_slice(&report);
        put_pkt_line(&mut expected, &band);
        expected.extend_from_slice(FLUSH_PKT);
        assert_eq!(body.as_bytes(), expected.as_slice());
    }

    #[test]
    fn a_push_is_answered_as_it_asked() {
        const PUSH: &str = "/acme/app.git/git-receive-pack";
        let lines = vec!["OneCLI: no".to_string()];
        // No sideband: one ERR line.
        let plain = HeldPush::of("POST", PUSH, &push_body("report-status")).unwrap();
        assert_eq!(plain.answer(&lines), b"0012ERR OneCLI: no");
        // A sideband but no report: a fatal error on band 3.
        let no_report = HeldPush::of("POST", PUSH, &push_body("side-band-64k")).unwrap();
        assert_eq!(no_report.answer(&lines), b"0010\x03OneCLI: no\n");
        // The old side-band: packets of at most 1000 bytes.
        let old = HeldPush::of("POST", PUSH, &push_body("side-band report-status")).unwrap();
        let long = vec!["x".repeat(3000)];
        let answer = old.answer(&long);
        let mut rest = answer.as_slice();
        while rest.len() >= 4 && &rest[..4] != b"0000" {
            let len = usize::from_str_radix(std::str::from_utf8(&rest[..4]).unwrap(), 16).unwrap();
            assert!(len <= 1000, "{len}");
            rest = &rest[len..];
        }
        assert_eq!(rest, FLUSH_PKT);
    }

    #[tokio::test]
    async fn a_push_whose_commands_were_not_read_is_told_its_status() {
        assert_eq!(
            HeldPush::of("POST", "/acme/app.git/git-receive-pack", b"0000"),
            None
        );
        assert_eq!(
            HeldPush::of("POST", "/acme/app.git/git-upload-pack", &push_body("")),
            None
        );
        let (status, kind, _) =
            text(readable("POST", "/acme/app.git/git-receive-pack", remote, denied()).await).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(kind, "text/plain; charset=utf-8");
    }

    #[tokio::test]
    async fn a_link_the_answer_gives_is_its_own_line() {
        let resp: Response<TestBody> =
            crate::response::blocked_by_policy("POST", "/x", "No pushes", Some("s1"), Some("v1"));
        let (_, _, body) =
            text(readable("POST", "/acme/app/git-receive-pack", remote, resp).await).await;
        let lines: Vec<&str> = body.lines().collect();
        assert!(lines[0].contains("No pushes"), "{body}");
        assert!(lines.last().unwrap().starts_with("OneCLI: http"), "{body}");
        assert!(
            lines[..lines.len() - 1].iter().all(|l| !l.contains("http")),
            "{body}"
        );
    }

    #[test]
    fn the_message_is_broken_between_words_to_fit_a_terminal() {
        let long = "word ".repeat(40);
        let lines = wrap(&long);
        assert!(lines.len() > 1);
        assert!(
            lines.iter().all(|l| l.chars().count() <= LINE_WIDTH),
            "{lines:?}"
        );
        assert_eq!(lines.join(" "), long.trim_end());
        // A word longer than a line, such as a link, is whole on its own.
        let link = format!("https://app.onecli.sh/v/{}", "x".repeat(80));
        assert_eq!(
            wrap(&format!("Open {link} now")),
            vec!["Open".to_string(), link, "now".to_string()]
        );
        assert_eq!(wrap(""), vec![String::new()]);
        // Exactly a line's worth stays one line.
        let full = "x".repeat(LINE_WIDTH);
        assert_eq!(wrap(&full), vec![full.clone()]);
    }

    #[tokio::test]
    async fn a_denial_reads_in_lines_that_fit_80_columns() {
        let (_, _, body) = text(readable("GET", CLONE, remote, denied()).await).await;
        assert!(body.lines().count() > 3, "{body}");
        for line in body.lines() {
            assert!("remote: ".len() + line.chars().count() <= 80, "{line}");
        }
    }

    #[tokio::test]
    async fn other_requests_and_the_upstreams_answers_are_left_alone() {
        let lfs: Response<TestBody> = crate::response::session_over();
        let lfs = readable("POST", "/acme/app.git/info/lfs/objects/batch", remote, lfs).await;
        assert_eq!(lfs.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(lfs.headers()[CONTENT_TYPE], "application/json");

        let mut upstream: Response<TestBody> =
            Response::new(Either::Left(Full::new(Bytes::from_static(b"{}"))));
        *upstream.status_mut() = StatusCode::UNAUTHORIZED;
        let upstream = readable("GET", CLONE, remote, upstream).await;
        assert_eq!(upstream.status(), StatusCode::UNAUTHORIZED);
        assert!(upstream.headers().get(CONTENT_TYPE).is_none());
    }

    #[tokio::test]
    async fn the_axum_form_says_the_same() {
        let resp = crate::response::multiple_services_axum(&[choice("svc-a", "github", None)]);
        let resp = readable_axum("GET", CLONE, remote, resp).await;
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        assert_eq!(resp.headers()[CONTENT_TYPE], "text/plain; charset=utf-8");
        let body = own_answer_bytes(resp.into_body()).await;
        let body = String::from_utf8(body.to_vec()).unwrap();
        assert!(body.contains("OneCLI:   svc-a  GitHub\n"), "{body}");
    }

    #[test]
    fn an_unreadable_answer_still_says_who_refused() {
        assert_eq!(
            words(b"not json", REMOTE),
            vec![format!("OneCLI: {REFUSED}")]
        );
    }
}
