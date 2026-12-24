//! The gateway's own answers, in the error format of the service called.
//!
//! A client shows the part of an error its service puts the words in, and
//! often nothing else. Sent the gateway's JSON, whose `error` is a code and
//! whose `message` is the words, Stripe's Python client fails on the code,
//! Google's Node client shows the code alone, and Slack's Node client sends
//! the call again for half an hour. The message, and the link a person must
//! open, are lost. So for a request to a service whose format the gateway
//! knows ([`Shape::of`]), and only for an answer the gateway wrote itself
//! ([`GatewayAnswer`]), the same code and words are sent in that format,
//! with the gateway's whole answer beside them under [`ANSWER_KEY`].
//!
//! A service that is not listed gets the gateway's JSON as it is: its
//! clients read a `message` at the top (GitHub, HubSpot, Twilio), or print
//! the body whole (Salesforce, Zendesk), or its format is not documented.
//!
//! Every header stays, and so does the status, but for the services whose
//! clients read an error's words only under another one ([`Shape::status`]).
//! The upstream's answers pass as they are.

use http_body_util::{BodyExt, Either, Full};
use hyper::body::Bytes;
use hyper::header::{ACCEPT, CONTENT_LENGTH};
use hyper::http::response::Parts;
use hyper::{Method, Request, Response, StatusCode};
use serde_json::{json, Map, Value};

use crate::aws_answer;
use crate::response::{own_answer_bytes, Decision, ForwardBody, GatewayAnswer, DECISION_HEADER};

/// Where an answer in a service's own format carries the gateway's answer,
/// as it would have been sent on its own: `{"error": <code>, "message": …}`
/// and the answer's other fields.
pub const ANSWER_KEY: &str = "onecli";

/// The error format a request's client reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    /// One of AWS's, which has several.
    Aws(aws_answer::Shape),
    /// `{"jsonrpc": "2.0", "error": {"code": 403, "message": …}}`: every MCP
    /// server's.
    JsonRpc,
    /// `{"error": {"code": "…", "type": "…", "message": …}}`.
    Error,
    /// [`Shape::Error`] with the HTTP status as its `code`, which these
    /// services' clients read as a number.
    ErrorByStatus,
    /// `{"errors": [{"code": "…", "message": …}]}`.
    Errors,
    /// `{"errors": ["…"]}`.
    ErrorTexts,
    /// `{"detail": "…"}`. No `error`: one of X's clients shows it in place
    /// of the detail.
    Detail,
    /// MongoDB Atlas: [`Shape::Detail`] with the HTTP status as its `error`.
    Atlas,
    /// `{"success": false, "errors": [{"code": 403, "message": …}]}`.
    Cloudflare,
    /// `{"error_summary": …, "user_message": {"text": …}}`.
    Dropbox,
    /// `{"message": …}`. No `error`: one of GitLab's clients shows it in
    /// place of the message.
    GitLab,
    /// `{"errorMessages": ["…"]}`.
    Jira,
    /// `{"message": …, "code": "restricted_resource"}`: Notion's clients
    /// show the message only beside a code of Notion's own.
    Notion,
    /// `{"ok": false, "error": "…"}`, and the words under
    /// `response_metadata`.
    Slack,
    /// `{"success": false, "message": …}`: what Snowflake's drivers read.
    Snowflake,
    /// `{"detail": {"error": "…"}}`.
    Tavily,
}

impl Shape {
    /// The format the client that made `req` to `hostname` reads. `None` for
    /// a service that is not listed (see the module's notes).
    #[must_use]
    pub fn of<B>(hostname: &str, req: &Request<B>) -> Option<Self> {
        if is_mcp(req) {
            return Some(Self::JsonRpc);
        }
        // A client may write a host in capitals, and with its last dot.
        let hostname = hostname.trim_end_matches('.').to_ascii_lowercase();
        aws_answer::Shape::of(&hostname, req.headers(), req.uri().query())
            .map(Self::Aws)
            .or_else(|| Self::of_service(&hostname, req.uri().path()))
    }

    fn of_service(hostname: &str, path: &str) -> Option<Self> {
        let under = |domain: &str| {
            hostname
                .strip_suffix(domain)
                .is_some_and(|label| label.ends_with('.'))
        };
        Some(match hostname {
            "api.stripe.com"
            | "files.stripe.com"
            | "graph.microsoft.com"
            | "api.vercel.com"
            | "api.bitbucket.org"
            | "api.timeless.day" => Self::Error,
            "api.pagerduty.com" | "api.eu.pagerduty.com" => Self::ErrorByStatus,
            _ if under("googleapis.com") => Self::ErrorByStatus,
            // OpenAI's format, which the others follow: people call them
            // with its client.
            _ if policy::is_llm_host(hostname) => Self::Error,
            "api.atlassian.com" if path.starts_with("/ex/confluence/") => Self::Errors,
            _ if under("atlassian.net") && path.starts_with("/wiki/") => Self::Errors,
            "api.monday.com" | "api.linear.app" | "api.fireflies.ai" | "api.affinity.co" => {
                Self::Errors
            }
            _ if under("jfrog.io") => Self::Errors,
            "api.usepylon.com" | "api.eu.usepylon.com" => Self::ErrorTexts,
            _ if under("datadoghq.com") || under("datadoghq.eu") || under("ddog-gov.com") => {
                Self::ErrorTexts
            }
            "api.x.com" | "hub.docker.com" | "cloud.onyx.app" | "us.posthog.com"
            | "eu.posthog.com" | "app.posthog.com" | "sentry.io" => Self::Detail,
            _ if under("sentry.io") => Self::Detail,
            "cloud.mongodb.com" => Self::Atlas,
            "api.cloudflare.com" => Self::Cloudflare,
            "api.dropboxapi.com" | "content.dropboxapi.com" => Self::Dropbox,
            "gitlab.com" => Self::GitLab,
            "api.atlassian.com" => Self::Jira,
            _ if under("atlassian.net") => Self::Jira,
            "api.notion.com" => Self::Notion,
            "slack.com" if path.starts_with("/api/") => Self::Slack,
            // Its SQL API reads a `message` at the top, as the gateway's
            // JSON has it.
            _ if under("snowflakecomputing.com") && !path.starts_with("/api/") => Self::Snowflake,
            "api.tavily.com" => Self::Tavily,
            _ => return None,
        })
    }

    /// The status the words are sent with. Slack's Node client sends a call
    /// again on any other than a 200, and Snowflake's drivers read a body's
    /// message only in one. Dropbox's Python client reads the body of a 400
    /// as words, and fails on the same body with a 403 or a 409.
    fn status(self, status: StatusCode) -> StatusCode {
        match self {
            Self::Slack | Self::Snowflake => StatusCode::OK,
            Self::Dropbox if status.is_client_error() => StatusCode::BAD_REQUEST,
            _ => status,
        }
    }

    /// The body sent for the gateway's `answer`, whose code and words are
    /// `code` and `message`. Changes the head where this format asks for it.
    fn put(
        self,
        parts: &mut Parts,
        answer: Map<String, Value>,
        code: &str,
        message: &str,
    ) -> String {
        let status = parts.status.as_u16();
        let mut body = match self {
            Self::Aws(shape) => return shape.put(parts, answer, code, message),
            Self::JsonRpc => json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": status, "message": message },
            }),
            Self::Error => json!({
                "type": "error",
                "error": { "type": code, "code": code, "message": message },
            }),
            Self::ErrorByStatus => json!({
                "error": { "code": status, "status": code, "message": message },
            }),
            Self::Errors => json!({
                "errors": [{ "code": code, "message": message, "extensions": { "code": code } }],
            }),
            Self::ErrorTexts => json!({ "errors": [message] }),
            Self::Detail => json!({ "code": code, "detail": message }),
            Self::Atlas => json!({ "error": status, "errorCode": code, "detail": message }),
            Self::Cloudflare => json!({
                "success": false,
                "errors": [{ "code": status, "message": message }],
                "messages": [],
                "result": null,
            }),
            Self::Dropbox => json!({
                "error_summary": message,
                "error": { ".tag": code },
                "user_message": { "locale": "en", "text": message },
            }),
            Self::GitLab => json!({ "message": message }),
            Self::Jira => json!({ "errorMessages": [message], "errors": {} }),
            Self::Notion => json!({
                "object": "error",
                "status": status,
                "code": "restricted_resource",
                "message": message,
            }),
            Self::Slack => json!({
                "ok": false,
                "error": code,
                // The Node client logs a message that starts so, and its
                // exception names the code alone.
                "response_metadata": { "messages": [format!("[ERROR] {message}")] },
            }),
            Self::Snowflake => json!({
                "success": false,
                // A number in a string: several drivers parse it.
                "code": status.to_string(),
                "message": message,
                "data": {},
            }),
            Self::Tavily => json!({ "detail": { "error": message } }),
        };
        body[ANSWER_KEY] = Value::Object(answer);
        // A refused session (its token is wrong, or it is over or paused)
        // stays a 401: `onecli` starts another session on it, and an agent
        // reads there that its calls stopped.
        let refused_session = parts
            .headers
            .get(DECISION_HEADER)
            .is_some_and(|decision| decision == Decision::Unauthenticated.as_str());
        if !refused_session {
            parts.status = self.status(parts.status);
        }
        body.to_string()
    }
}

/// Whether a request is an MCP client's message to its server: a `POST` that
/// takes an answer as JSON or as an event stream, which the protocol asks of
/// every one.
fn is_mcp<B>(req: &Request<B>) -> bool {
    // A client may send one header with both, or one for each.
    let accepts = |kind: &str| {
        req.headers()
            .get_all(ACCEPT)
            .iter()
            .filter_map(|accept| accept.to_str().ok())
            .any(|accept| accept.contains(kind))
    };
    req.method() == Method::POST && accepts("application/json") && accepts("text/event-stream")
}

/// `resp`, put in `shape` when it is the gateway's own answer (see the
/// module's notes).
pub async fn readable<S>(
    shape: Option<Shape>,
    resp: Response<ForwardBody<S>>,
) -> Response<ForwardBody<S>> {
    let Some(shape) = shape.filter(|_| is_gateway_answer(&resp)) else {
        return resp;
    };
    let (parts, body) = resp.into_parts();
    let Either::Left(full) = body else {
        return Response::from_parts(parts, body);
    };
    let json = match full.collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(never) => match never {},
    };
    let (parts, answer) = put_in(shape, parts, json);
    Response::from_parts(parts, Either::Left(Full::new(answer)))
}

/// [`readable`] for a response with an `axum` body (the plain-HTTP proxy
/// and the address form).
pub async fn readable_axum(
    shape: Option<Shape>,
    resp: Response<axum::body::Body>,
) -> Response<axum::body::Body> {
    let Some(shape) = shape.filter(|_| is_gateway_answer(&resp)) else {
        return resp;
    };
    let (parts, body) = resp.into_parts();
    let (parts, answer) = put_in(shape, parts, own_answer_bytes(body).await);
    Response::from_parts(parts, axum::body::Body::from(answer))
}

/// Whether the gateway wrote `resp` for the service's client. A 407 is for
/// the client's proxy settings, which read its status and no body.
fn is_gateway_answer<B>(resp: &Response<B>) -> bool {
    resp.extensions().get::<GatewayAnswer>().is_some()
        && resp.status() != StatusCode::PROXY_AUTHENTICATION_REQUIRED
}

/// The head and body sent for an answer whose JSON body is `json`. An
/// answer with no `error` code (one already put in git's words) stays as it
/// is.
fn put_in(shape: Shape, mut parts: Parts, json: Bytes) -> (Parts, Bytes) {
    let Ok(answer) = serde_json::from_slice::<Map<String, Value>>(&json) else {
        return (parts, json);
    };
    let Some(code) = answer
        .get("error")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return (parts, json);
    };
    let message = message(&answer);
    let body = shape.put(&mut parts, answer, &code, &message);
    parts.headers.remove(CONTENT_LENGTH);
    (parts, Bytes::from(body))
}

/// The answer's words: its message, then any link it gives that the
/// message does not already hold. These clients show the message alone.
fn message(answer: &Map<String, Value>) -> String {
    let mut message = answer
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let links: Vec<&str> = answer
        .iter()
        .filter(|(name, _)| *name == "url" || name.ends_with("_url"))
        .filter_map(|(_, url)| url.as_str())
        .filter(|url| !message.contains(url))
        .collect();
    for link in links {
        if !message.is_empty() {
            message.push(' ');
        }
        message.push_str(link);
    }
    message
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::response::test_support::TestBody;
    use crate::response::{approval_pending, Waits, APPROVAL_ID_HEADER, ERROR_HEADER};
    use hyper::header::CONTENT_TYPE;

    const LINK: &str = "https://app.onecli.sh/approve/v_1/s_1";

    fn pending() -> Response<TestBody> {
        approval_pending("ap-1", LINK, 1_800_000_000, Waits::ForAPerson)
    }

    async fn body(resp: Response<TestBody>) -> Value {
        let Either::Left(full) = resp.into_body() else {
            panic!("a gateway answer is a full body");
        };
        serde_json::from_slice(&full.collect().await.unwrap().to_bytes()).unwrap()
    }

    fn told(method: &str, url: &str, accept: Option<&str>) -> Option<Shape> {
        let mut req = Request::builder().method(method).uri(url);
        if let Some(accept) = accept {
            req = req.header(ACCEPT, accept);
        }
        let req = req.body(()).unwrap();
        let host = req.uri().host().unwrap().to_owned();
        Shape::of(&host, &req)
    }

    #[test]
    fn a_service_is_told_by_its_host() {
        for (url, shape) in [
            ("https://api.stripe.com/v1/customers", Some(Shape::Error)),
            ("https://api.openai.com/v1/models", Some(Shape::Error)),
            (
                "https://openrouter.ai/api/v1/chat/completions",
                Some(Shape::Error),
            ),
            (
                "https://generativelanguage.googleapis.com/v1beta/models",
                Some(Shape::ErrorByStatus),
            ),
            ("https://graph.microsoft.com/v1.0/me", Some(Shape::Error)),
            (
                "https://api.pagerduty.com/users",
                Some(Shape::ErrorByStatus),
            ),
            (
                "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
                Some(Shape::ErrorByStatus),
            ),
            (
                "https://us-central1-aiplatform.googleapis.com/v1/x",
                Some(Shape::ErrorByStatus),
            ),
            (
                "https://api.atlassian.com/ex/confluence/c1/wiki/api/v2/pages",
                Some(Shape::Errors),
            ),
            (
                "https://api.atlassian.com/ex/jira/c1/rest/api/3/issue",
                Some(Shape::Jira),
            ),
            (
                "https://acme.jfrog.io/artifactory/api/repositories",
                Some(Shape::Errors),
            ),
            (
                "https://api.us5.datadoghq.com/api/v1/monitor",
                Some(Shape::ErrorTexts),
            ),
            (
                "https://us.sentry.io/api/0/organizations/",
                Some(Shape::Detail),
            ),
            ("https://slack.com/api/chat.postMessage", Some(Shape::Slack)),
            (
                "https://acme.atlassian.net/wiki/api/v2/pages",
                Some(Shape::Errors),
            ),
            (
                "https://acme.atlassian.net/rest/api/3/issue",
                Some(Shape::Jira),
            ),
            ("https://slack.com/oauth/authorize", None),
            (
                "https://acme-x1.snowflakecomputing.com/queries/v1/query-request",
                Some(Shape::Snowflake),
            ),
            (
                "https://acme-x1.snowflakecomputing.com/api/v2/statements",
                None,
            ),
            (
                "https://sts.amazonaws.com/?Action=GetCallerIdentity",
                Some(Shape::Aws(aws_answer::Shape::Query)),
            ),
            // Their clients read the gateway's JSON.
            ("https://api.github.com/user", None),
            (
                "https://acme.my.salesforce.com/services/data/v60.0/sobjects/Lead",
                None,
            ),
            // Capitals and a last dot name the same host.
            ("https://api.stripe.com./v1/customers", Some(Shape::Error)),
            ("https://API.Stripe.com/v1/customers", Some(Shape::Error)),
            ("https://ACME.jfrog.IO/api/v1", Some(Shape::Errors)),
            // A name that only ends like a listed one.
            ("https://notgoogleapis.com/", None),
            ("https://googleapis.com.example.com/", None),
            ("https://example.com/", None),
        ] {
            assert_eq!(told("POST", url, None), shape, "{url}");
        }
    }

    #[test]
    fn an_mcp_client_is_told_by_what_it_accepts() {
        const BOTH: Option<&str> = Some("application/json, text/event-stream");
        for url in [
            "https://mcp.tavily.com/mcp/",
            "https://mcp.example.com/",
            "https://api.stripe.com/mcp",
        ] {
            assert_eq!(told("POST", url, BOTH), Some(Shape::JsonRpc), "{url}");
        }
        // The stream it opens to listen has no call to answer.
        assert_eq!(told("GET", "https://mcp.example.com/", BOTH), None);
        assert_eq!(
            told("POST", "https://mcp.example.com/", Some("application/json")),
            None
        );
    }

    #[test]
    fn an_mcp_client_may_name_each_type_in_a_header_of_its_own() {
        let req = |types: &[&str]| {
            types
                .iter()
                .fold(Request::post("https://mcp.example.com/mcp"), |req, kind| {
                    req.header(ACCEPT, *kind)
                })
                .body(())
                .unwrap()
        };
        let both = req(&["application/json", "text/event-stream"]);
        assert_eq!(Shape::of("mcp.example.com", &both), Some(Shape::JsonRpc));
        let twice = req(&["application/json", "application/json"]);
        assert_eq!(Shape::of("mcp.example.com", &twice), None);
    }

    /// Each format, and where its clients find the words.
    const WORDS_AT: [(Shape, &str); 15] = [
        (Shape::JsonRpc, "/error/message"),
        (Shape::Error, "/error/message"),
        (Shape::ErrorByStatus, "/error/message"),
        (Shape::Errors, "/errors/0/message"),
        (Shape::ErrorTexts, "/errors/0"),
        (Shape::Detail, "/detail"),
        (Shape::Atlas, "/detail"),
        (Shape::Cloudflare, "/errors/0/message"),
        (Shape::Dropbox, "/user_message/text"),
        (Shape::GitLab, "/message"),
        (Shape::Jira, "/errorMessages/0"),
        (Shape::Notion, "/message"),
        (Shape::Slack, "/response_metadata/messages/0"),
        (Shape::Snowflake, "/message"),
        (Shape::Tavily, "/detail/error"),
    ];

    #[tokio::test]
    async fn every_format_has_the_words_and_the_whole_answer() {
        let plain = body(pending()).await;
        for (shape, words) in WORDS_AT {
            let resp = readable(Some(shape), pending()).await;
            let headers = resp.headers();
            assert_eq!(headers[ERROR_HEADER], "approval_pending", "{shape:?}");
            assert_eq!(headers[APPROVAL_ID_HEADER], "ap-1", "{shape:?}");
            assert_eq!(headers["x-should-retry"], "false", "{shape:?}");
            assert_eq!(headers[CONTENT_TYPE], "application/json", "{shape:?}");
            assert_eq!(
                resp.status().as_u16(),
                match shape {
                    Shape::Slack | Shape::Snowflake => 200,
                    Shape::Dropbox => 400,
                    _ => 403,
                },
                "{shape:?}"
            );
            let sent = body(resp).await;
            let said = sent.pointer(words).and_then(Value::as_str).unwrap();
            assert!(said.contains("A person must approve"), "{shape:?}: {said}");
            assert!(said.ends_with(LINK), "{shape:?}: {said}");
            assert_eq!(sent[ANSWER_KEY], plain, "{shape:?}");
        }
    }

    /// What a client does with a wrong type here is worse than no words: it
    /// fails to read the answer at all.
    #[tokio::test]
    async fn the_codes_have_the_type_each_client_reads() {
        for (shape, at, value) in [
            (Shape::Error, "/error/code", json!("approval_pending")),
            (Shape::ErrorByStatus, "/error/code", json!(403)),
            (Shape::Atlas, "/error", json!(403)),
            (Shape::Cloudflare, "/errors/0/code", json!(403)),
            (Shape::Notion, "/code", json!("restricted_resource")),
            (Shape::Slack, "/error", json!("approval_pending")),
            (Shape::Slack, "/ok", json!(false)),
            (Shape::Snowflake, "/code", json!("403")),
        ] {
            let sent = body(readable(Some(shape), pending()).await).await;
            assert_eq!(sent.pointer(at), Some(&value), "{shape:?} {at}");
        }
        for shape in [Shape::GitLab, Shape::Detail] {
            let sent = body(readable(Some(shape), pending()).await).await;
            assert!(sent.get("error").is_none(), "{shape:?}: {sent}");
        }
    }

    #[tokio::test]
    async fn a_link_the_message_lacks_is_added_to_the_words() {
        let resp: Response<TestBody> =
            crate::response::blocked_by_policy("POST", "/x", "No writes", None, None);
        let sent = body(readable(Some(Shape::Error), resp).await).await;
        let words = sent["error"]["message"].as_str().unwrap();
        assert!(
            words.rsplit(' ').next().unwrap().starts_with("http"),
            "{words}"
        );
    }

    /// Dropbox's client retries a 5xx, and reads its body as words.
    #[tokio::test]
    async fn dropbox_keeps_a_server_error() {
        let failed: Response<TestBody> = crate::response::resolution_failed();
        let status = failed.status();
        assert!(status.is_server_error());
        assert_eq!(
            readable(Some(Shape::Dropbox), failed).await.status(),
            status
        );
    }

    #[tokio::test]
    async fn a_refused_session_stays_a_401_in_every_format() {
        for (shape, words) in WORDS_AT {
            let resp = readable_axum(Some(shape), crate::response::bearer_required()).await;
            assert_eq!(resp.status(), StatusCode::UNAUTHORIZED, "{shape:?}");
            assert_eq!(resp.headers()[ERROR_HEADER], "unauthenticated", "{shape:?}");
            let sent: Value =
                serde_json::from_slice(&own_answer_bytes(resp.into_body()).await).unwrap();
            assert!(sent.pointer(words).is_some(), "{shape:?}: {sent}");

            for (code, refused) in [
                ("session_over", crate::response::session_over()),
                ("session_paused", crate::response::session_paused()),
            ] {
                let resp = readable(Some(shape), refused).await;
                assert_eq!(resp.status(), StatusCode::UNAUTHORIZED, "{shape:?}: {code}");
                let sent = body(resp).await;
                assert_eq!(sent[ANSWER_KEY]["error"], code, "{shape:?}");
                assert!(sent.pointer(words).is_some(), "{shape:?}: {sent}");
            }
        }
    }

    #[tokio::test]
    async fn what_is_not_the_gateways_answer_to_the_client_is_left_alone() {
        const UPSTREAM: &[u8] = br#"{"error":"nope","message":"no"}"#;
        let mut upstream: Response<TestBody> =
            Response::new(Either::Left(Full::new(Bytes::from_static(UPSTREAM))));
        *upstream.status_mut() = StatusCode::FORBIDDEN;
        let upstream = readable(Some(Shape::Slack), upstream).await;
        assert_eq!(upstream.status(), StatusCode::FORBIDDEN);
        assert!(body(upstream).await.get(ANSWER_KEY).is_none());

        // A client asked for its proxy password must see the 407.
        let resp = crate::response::proxy_auth_required();
        let resp = readable_axum(Some(Shape::Slack), resp).await;
        assert_eq!(resp.status(), StatusCode::PROXY_AUTHENTICATION_REQUIRED);

        let unlisted = body(readable(None, pending()).await).await;
        assert_eq!(unlisted["error"], "approval_pending");
        assert!(unlisted.get(ANSWER_KEY).is_none());
    }

    #[tokio::test]
    async fn an_answer_already_in_gits_words_is_left_alone() {
        let resp = crate::git_answer::readable(
            "GET",
            "/acme/app.git/info/refs?service=git-upload-pack",
            || "https://gitlab.com/".to_owned(),
            pending(),
        )
        .await;
        let resp = readable(Some(Shape::GitLab), resp).await;
        assert_eq!(resp.headers()[CONTENT_TYPE], "text/plain; charset=utf-8");
    }
}
