//! The gateway's own answers, in the shape AWS clients read.
//!
//! An AWS client reads a refusal in its service's own error shape and shows
//! nothing else. Sent the gateway's JSON, the AWS CLI prints a bare
//! `Forbidden` for S3 and an XML parse error for STS and EC2, so the message
//! and the link a person must open are lost. So for a request to a host the
//! AWS app owns ([`apps::finalizer_for_host`]), the same code and words are
//! sent in the shape that service's clients read ([`Shape`]), as every
//! listed service's are (`crate::service_answer`):
//!
//! - S3: `<Error><Code>…</Code><Message>…</Message></Error>`;
//! - the query protocol (STS, IAM, SNS) and the other XML services:
//!   `<ErrorResponse><Error><Type>…</Type><Code>…</Code><Message>…</Message></Error></ErrorResponse>`;
//! - EC2: `<Response><Errors><Error><Code>…</Code><Message>…</Message></Error></Errors></Response>`;
//! - the JSON protocols (DynamoDB, Lambda): the gateway's JSON with the code
//!   also as `__type` and in `x-amzn-errortype`.
//!
//! The code is the gateway's own (`approval_pending`), so a client prints
//! `An error occurred (approval_pending) when calling …: <message>`. No
//! shape carries a request id: the request never reached AWS, and its
//! clients read one only when it is there.

use hyper::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use hyper::http::response::Parts;
use percent_encoding::percent_decode_str;
use serde_json::{Map, Value};

use apps::RequestFinalizer;

/// The header the JSON protocols name an error's code in.
const ERROR_TYPE_HEADER: &str = "x-amzn-errortype";

/// The header a client of Smithy's RPC protocols names its protocol in.
const SMITHY_PROTOCOL_HEADER: &str = "smithy-protocol";

/// The last part of a SigV4 credential scope, after the service's name.
const SCOPE_END: &str = "aws4_request";

const XML_DECLARATION: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n";

/// The error shape an AWS service's clients read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    /// S3's XML, with `Error` as its root.
    S3,
    /// The query protocol's XML, with `ErrorResponse` as its root. AWS's
    /// REST XML services other than S3 answer the same.
    Query,
    /// EC2's XML, with `Response` as its root.
    Ec2,
    /// The JSON protocols, `awsJson` and `restJson`.
    Json,
}

impl Shape {
    /// The shape the client that made a request reads, told from the
    /// request: `hostname`, its `headers` and its `query` string. `None`
    /// for a host the AWS app does not own, and for an AWS request whose
    /// protocol is not one of these (CBOR): its answer stays as it is.
    ///
    /// The service is the one the request is signed for, or else a label of
    /// the host. A request with a form body, or an `Action` in its query,
    /// speaks the query protocol. What is left speaks JSON: every other AWS
    /// service does, and that shape only adds to the gateway's own JSON.
    #[must_use]
    pub fn of(hostname: &str, headers: &HeaderMap, query: Option<&str>) -> Option<Self> {
        if !matches!(
            apps::finalizer_for_host(hostname),
            Some(RequestFinalizer::AwsSigV4 | RequestFinalizer::AwsAssumeRole)
        ) {
            return None;
        }
        let content_type = headers
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .map(|media| media.trim().to_ascii_lowercase())
            .unwrap_or_default();
        if content_type.starts_with("application/x-amz-json-1.") {
            return Some(Self::Json);
        }
        let signed_for = signing_service(headers, query);
        let service_is = |named: fn(&str) -> bool| match &signed_for {
            Some(service) => named(service),
            None => hostname.split('.').any(named),
        };
        if service_is(is_s3) {
            return Some(Self::S3);
        }
        let ec2 = service_is(|service| service == "ec2");
        if content_type == "application/x-www-form-urlencoded"
            || query_value(query, "Action").is_some()
        {
            return Some(if ec2 { Self::Ec2 } else { Self::Query });
        }
        if ec2 {
            return Some(Self::Ec2);
        }
        if service_is(|service| service == "route53" || service == "cloudfront") {
            return Some(Self::Query);
        }
        if content_type == "application/cbor" || headers.contains_key(SMITHY_PROTOCOL_HEADER) {
            return None;
        }
        Some(Self::Json)
    }
}

/// Whether `service` is one of S3's names: `s3` itself, a signing name
/// (`s3-outposts`, `s3express`) or a host label (`s3-control`,
/// `s3-us-west-2`). S3 Tables and S3 Vectors speak JSON and are not.
fn is_s3(service: &str) -> bool {
    service == "s3" || service.starts_with("s3-") || service.starts_with("s3express")
}

/// The service a request is signed for: the part of its SigV4 credential
/// scope before `aws4_request`, in `Authorization` or, for a presigned URL,
/// in the query's `X-Amz-Credential`.
fn signing_service(headers: &HeaderMap, query: Option<&str>) -> Option<String> {
    let from_header = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split_once("Credential="))
        .map(|(_, rest)| rest.split([',', ' ']).next().unwrap_or_default().to_owned());
    let credential = from_header.or_else(|| query_value(query, "X-Amz-Credential"))?;
    let mut scope = credential.rsplit('/');
    (scope.next() == Some(SCOPE_END))
        .then(|| scope.next().map(str::to_ascii_lowercase))
        .flatten()
        .filter(|service| !service.is_empty())
}

/// The value of `name` in a query string, percent-decoded.
fn query_value(query: Option<&str>, name: &str) -> Option<String> {
    query?
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(key, _)| *key == name)
        .map(|(_, value)| percent_decode_str(value).decode_utf8_lossy().into_owned())
}

impl Shape {
    /// The body an AWS client is sent for the gateway's `answer`, whose code
    /// and words are `code` and `message`. Names its media type, and the
    /// code of a JSON one, in the head.
    pub(crate) fn put(
        self,
        parts: &mut Parts,
        mut answer: Map<String, Value>,
        code: &str,
        message: &str,
    ) -> String {
        let (content_type, body) = match self {
            Self::S3 => (
                "application/xml",
                format!(
                    "{XML_DECLARATION}<Error><Code>{}</Code><Message>{}</Message></Error>",
                    xml_text(code),
                    xml_text(message)
                ),
            ),
            Self::Query => {
                let fault = if parts.status.is_server_error() {
                    "Receiver"
                } else {
                    "Sender"
                };
                (
                    "text/xml",
                    format!(
                        "{XML_DECLARATION}<ErrorResponse><Error><Type>{fault}</Type>\
                         <Code>{}</Code><Message>{}</Message></Error></ErrorResponse>",
                        xml_text(code),
                        xml_text(message)
                    ),
                )
            }
            Self::Ec2 => (
                "text/xml",
                format!(
                    "{XML_DECLARATION}<Response><Errors><Error><Code>{}</Code>\
                     <Message>{}</Message></Error></Errors></Response>",
                    xml_text(code),
                    xml_text(message)
                ),
            ),
            Self::Json => {
                // A code the gateway wrote is always a header value. One that
                // is not is still named in the body.
                if let Ok(value) = HeaderValue::from_str(code) {
                    parts.headers.insert(ERROR_TYPE_HEADER, value);
                }
                answer.insert("__type".to_owned(), Value::from(code));
                answer.insert("message".to_owned(), Value::from(message));
                ("application/json", Value::Object(answer).to_string())
            }
        };
        parts
            .headers
            .insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
        body
    }
}

/// `text` as XML character data: its markup escaped, and every control
/// character XML 1.0 has no place for as a space.
fn xml_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\t' | '\n' | '\r' => out.push(c),
            c if c.is_control() || matches!(c, '\u{fffe}' | '\u{ffff}') => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::response::test_support::TestBody;
    use crate::response::{own_answer_bytes, APPROVAL_ID_HEADER, DECISION_HEADER, ERROR_HEADER};
    use crate::service_answer;
    use http_body_util::{BodyExt, Either, Full};
    use hyper::body::Bytes;
    use hyper::header::CONTENT_LENGTH;
    use hyper::{Response, StatusCode};

    const LINK: &str = "https://app.onecli.sh/approve/v_1/s_1";
    const SIGNED: &str = "AWS4-HMAC-SHA256 Credential=EXAMPLE/20260101/us-east-1/";

    fn request(headers: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in headers {
            map.insert(*name, value.parse().unwrap());
        }
        map
    }

    fn signed_for(service: &str) -> String {
        format!("{SIGNED}{service}/aws4_request, SignedHeaders=host, Signature=00")
    }

    fn pending() -> Response<TestBody> {
        crate::response::approval_pending(
            "ap-1",
            LINK,
            1_800_000_000,
            crate::response::Waits::ForAPerson,
        )
    }

    async fn readable(shape: Option<Shape>, resp: Response<TestBody>) -> Response<TestBody> {
        service_answer::readable(shape.map(service_answer::Shape::Aws), resp).await
    }

    async fn readable_axum(
        shape: Option<Shape>,
        resp: Response<axum::body::Body>,
    ) -> Response<axum::body::Body> {
        service_answer::readable_axum(shape.map(service_answer::Shape::Aws), resp).await
    }

    async fn text(resp: Response<TestBody>) -> String {
        let Either::Left(full) = resp.into_body() else {
            panic!("a gateway answer is a full body");
        };
        let bytes = full.collect().await.unwrap().to_bytes();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    #[test]
    fn the_shape_is_told_from_the_request() {
        const JSON_1_0: (&str, &str) = ("content-type", "application/x-amz-json-1.0");
        const FORM: (&str, &str) = (
            "content-type",
            "application/x-www-form-urlencoded; charset=utf-8",
        );
        /// A request's headers, by name.
        type Headers = [(&'static str, &'static str)];
        /// The host, the headers, the service it is signed for, the query,
        /// and the shape told.
        type Case = (
            &'static str,
            &'static Headers,
            Option<&'static str>,
            Option<&'static str>,
            Option<Shape>,
        );
        let cases: &[Case] = &[
            (
                "s3.us-east-1.amazonaws.com",
                &[],
                Some("s3"),
                None,
                Some(Shape::S3),
            ),
            (
                "my-bucket.s3.amazonaws.com",
                &[],
                None,
                None,
                Some(Shape::S3),
            ),
            (
                "ec2.s3.eu-west-1.amazonaws.com",
                &[],
                None,
                None,
                Some(Shape::S3),
            ),
            (
                "123456789012.s3-control.us-east-1.amazonaws.com",
                &[],
                None,
                None,
                Some(Shape::S3),
            ),
            (
                "b--use1-az4--x-s3.s3express-use1-az4.us-east-1.amazonaws.com",
                &[],
                Some("s3express"),
                None,
                Some(Shape::S3),
            ),
            // A private endpoint's host names no service: the signature does.
            (
                "vpce-0a1b-2c3d.vpce.amazonaws.com",
                &[],
                Some("s3"),
                None,
                Some(Shape::S3),
            ),
            (
                "sts.amazonaws.com",
                &[FORM],
                Some("sts"),
                None,
                Some(Shape::Query),
            ),
            ("iam.amazonaws.com", &[FORM], None, None, Some(Shape::Query)),
            (
                "sns.us-east-1.amazonaws.com",
                &[],
                None,
                Some("Version=2010-03-31&Action=ListTopics"),
                Some(Shape::Query),
            ),
            (
                "ec2.eu-west-1.amazonaws.com",
                &[FORM],
                Some("ec2"),
                None,
                Some(Shape::Ec2),
            ),
            (
                "ec2.eu-west-1.amazonaws.com",
                &[],
                None,
                Some("Action=DescribeRegions"),
                Some(Shape::Ec2),
            ),
            ("ec2.us-east-1.api.aws", &[], None, None, Some(Shape::Ec2)),
            (
                "route53.amazonaws.com",
                &[],
                Some("route53"),
                None,
                Some(Shape::Query),
            ),
            (
                "cloudfront.amazonaws.com",
                &[],
                None,
                None,
                Some(Shape::Query),
            ),
            (
                "dynamodb.us-east-1.amazonaws.com",
                &[JSON_1_0],
                Some("dynamodb"),
                None,
                Some(Shape::Json),
            ),
            // SQS speaks JSON now, and its old query form still reads XML.
            (
                "sqs.us-east-1.amazonaws.com",
                &[JSON_1_0],
                Some("sqs"),
                None,
                Some(Shape::Json),
            ),
            (
                "sqs.us-east-1.amazonaws.com",
                &[FORM],
                Some("sqs"),
                None,
                Some(Shape::Query),
            ),
            (
                "lambda.us-east-1.amazonaws.com",
                &[],
                Some("lambda"),
                None,
                Some(Shape::Json),
            ),
            (
                "lambda.us-west-2.api.aws",
                &[("content-type", "application/json")],
                None,
                None,
                Some(Shape::Json),
            ),
            (
                "s3tables.us-east-1.amazonaws.com",
                &[],
                Some("s3tables"),
                None,
                Some(Shape::Json),
            ),
            // CBOR is none of the shapes.
            (
                "monitoring.us-east-1.amazonaws.com",
                &[
                    ("content-type", "application/cbor"),
                    ("smithy-protocol", "rpc-v2-cbor"),
                ],
                Some("monitoring"),
                None,
                None,
            ),
            // Not AWS's hosts, whatever the request looks like.
            ("api.github.com", &[JSON_1_0], Some("s3"), None, None),
            ("s3.example.com", &[], Some("s3"), None, None),
            ("amazonaws.com", &[FORM], None, None, None),
        ];
        for (host, headers, service, query, shape) in cases {
            let mut headers = request(headers);
            if let Some(service) = service {
                headers.insert(AUTHORIZATION, signed_for(service).parse().unwrap());
            }
            assert_eq!(
                Shape::of(host, &headers, *query),
                *shape,
                "{host} {service:?} {query:?}"
            );
        }
    }

    #[test]
    fn the_service_is_the_one_the_request_is_signed_for() {
        let header = request(&[("authorization", &signed_for("sts"))]);
        assert_eq!(signing_service(&header, None).as_deref(), Some("sts"));
        // SigV4A's scope has no region.
        let v4a = request(&[(
            "authorization",
            "AWS4-ECDSA-P256-SHA256 Credential=EXAMPLE/20260101/s3/aws4_request, Signature=00",
        )]);
        assert_eq!(signing_service(&v4a, None).as_deref(), Some("s3"));
        // A presigned URL carries the scope in its query.
        let presigned = "X-Amz-Algorithm=AWS4-HMAC-SHA256\
                         &X-Amz-Credential=EXAMPLE%2F20260101%2Fus-east-1%2Fs3%2Faws4_request";
        assert_eq!(
            signing_service(&HeaderMap::new(), Some(presigned)).as_deref(),
            Some("s3")
        );
        let bearer = request(&[("authorization", "Bearer abc")]);
        assert_eq!(signing_service(&bearer, None), None);
        let other = request(&[("authorization", "X Credential=a/b/c/d/not_a_scope")]);
        assert_eq!(signing_service(&other, None), None);
    }

    #[tokio::test]
    async fn s3_reads_an_error_root() {
        let resp = readable(Some(Shape::S3), pending()).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(resp.headers()[CONTENT_TYPE], "application/xml");
        let body = text(resp).await;
        assert!(
            body.starts_with(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
                 <Error><Code>approval_pending</Code><Message>A person must approve"
            ),
            "{body}"
        );
        assert!(
            body.ends_with(&format!("{LINK}</Message></Error>")),
            "{body}"
        );
    }

    #[tokio::test]
    async fn the_query_protocol_reads_an_error_response() {
        let body = text(readable(Some(Shape::Query), pending()).await).await;
        assert!(
            body.contains(
                "<ErrorResponse><Error><Type>Sender</Type><Code>approval_pending</Code><Message>"
            ),
            "{body}"
        );
        assert!(
            body.ends_with(&format!("{LINK}</Message></Error></ErrorResponse>")),
            "{body}"
        );
        // The gateway's own trouble is not the sender's fault.
        let failed: Response<TestBody> = crate::response::resolution_failed();
        assert!(failed.status().is_server_error());
        let body = text(readable(Some(Shape::Query), failed).await).await;
        assert!(body.contains("<Type>Receiver</Type>"), "{body}");
    }

    #[tokio::test]
    async fn ec2_reads_a_response_root() {
        let resp = readable(Some(Shape::Ec2), pending()).await;
        assert_eq!(resp.headers()[CONTENT_TYPE], "text/xml");
        let body = text(resp).await;
        assert!(
            body.contains("<Response><Errors><Error><Code>approval_pending</Code><Message>"),
            "{body}"
        );
        assert!(
            body.ends_with(&format!("{LINK}</Message></Error></Errors></Response>")),
            "{body}"
        );
    }

    #[tokio::test]
    async fn json_keeps_the_answer_and_names_its_code_the_aws_way() {
        let resp = readable(Some(Shape::Json), pending()).await;
        assert_eq!(resp.headers()[CONTENT_TYPE], "application/json");
        assert_eq!(resp.headers()[ERROR_TYPE_HEADER], "approval_pending");
        let body: Value = serde_json::from_str(&text(resp).await).unwrap();
        assert_eq!(body["__type"], "approval_pending");
        assert_eq!(body["error"], "approval_pending");
        assert_eq!(body["approval_id"], "ap-1");
        assert_eq!(body["url"], LINK);
        assert!(body["message"].as_str().unwrap().ends_with(LINK));
    }

    #[tokio::test]
    async fn the_status_and_every_header_stay() {
        for shape in [Shape::S3, Shape::Query, Shape::Ec2, Shape::Json] {
            let resp = readable(Some(shape), pending()).await;
            assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{shape:?}");
            let headers = resp.headers();
            assert_eq!(headers[DECISION_HEADER], "needs_approval", "{shape:?}");
            assert_eq!(headers[APPROVAL_ID_HEADER], "ap-1", "{shape:?}");
            assert_eq!(headers[ERROR_HEADER], "approval_pending", "{shape:?}");
            assert_eq!(headers["x-should-retry"], "false", "{shape:?}");
            assert!(headers.get(CONTENT_LENGTH).is_none(), "{shape:?}");
        }
    }

    #[tokio::test]
    async fn a_link_the_message_lacks_is_added_to_it() {
        let resp: Response<TestBody> =
            crate::response::blocked_by_policy("POST", "/x", "No <writes> & \"more\"", None, None);
        let body = text(readable(Some(Shape::S3), resp).await).await;
        assert!(body.contains("<Code>blocked_by_policy</Code>"), "{body}");
        // The rule's name is a person's text: it is escaped.
        assert!(
            body.contains("rule \"No &lt;writes&gt; &amp; \"more\"\"."),
            "{body}"
        );
        let message = body
            .split_once("<Message>")
            .and_then(|(_, rest)| rest.split_once("</Message>"))
            .map(|(message, _)| message)
            .unwrap();
        let link = message.rsplit(' ').next().unwrap();
        assert!(link.starts_with("http"), "{body}");
        assert_eq!(message.matches(link).count(), 1, "{body}");
    }

    #[test]
    fn xml_text_is_escaped_and_has_no_control_characters() {
        assert_eq!(
            xml_text("a<b>&c \"d\" 'e'\u{1b}[31m\u{0}\tf\n"),
            "a&lt;b&gt;&amp;c \"d\" 'e' [31m \tf\n"
        );
        assert_eq!(xml_text("]]> é 日本"), "]]&gt; é 日本");
    }

    #[tokio::test]
    async fn an_unknown_protocol_and_the_upstreams_answers_are_left_alone() {
        // No shape was told for the request.
        let resp = readable(None, pending()).await;
        assert_eq!(resp.headers()[CONTENT_TYPE], "application/json");
        let body: Value = serde_json::from_str(&text(resp).await).unwrap();
        assert_eq!(body["error"], "approval_pending");
        assert!(body.get("__type").is_none());

        // The upstream's own refusal, JSON with an `error` and all.
        const UPSTREAM: &[u8] = br#"{"error":"AccessDenied","message":"no"}"#;
        let mut upstream: Response<TestBody> =
            Response::new(Either::Left(Full::new(Bytes::from_static(UPSTREAM))));
        *upstream.status_mut() = StatusCode::FORBIDDEN;
        let upstream = readable(Some(Shape::S3), upstream).await;
        assert!(upstream.headers().get(CONTENT_TYPE).is_none());
        assert_eq!(text(upstream).await.as_bytes(), UPSTREAM);
    }

    #[tokio::test]
    async fn an_answer_already_in_gits_words_is_left_alone() {
        let resp = crate::git_answer::readable(
            "GET",
            "/v1/repos/app/info/refs?service=git-upload-pack",
            || "https://git-codecommit.us-east-1.amazonaws.com/".to_owned(),
            pending(),
        )
        .await;
        let resp = readable(Some(Shape::Json), resp).await;
        assert_eq!(resp.headers()[CONTENT_TYPE], "text/plain; charset=utf-8");
        assert!(resp.headers().get(ERROR_TYPE_HEADER).is_none());
        assert!(text(resp).await.starts_with("OneCLI: "));
    }

    #[tokio::test]
    async fn the_axum_form_says_the_same() {
        let resp = crate::response::invalid_proxy_target();
        let resp = readable_axum(Some(Shape::Ec2), resp).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert_eq!(resp.headers()[CONTENT_TYPE], "text/xml");
        let body = own_answer_bytes(resp.into_body()).await;
        let body = String::from_utf8(body.to_vec()).unwrap();
        assert!(body.contains("<Response><Errors><Error><Code>"), "{body}");

        let untouched = readable_axum(None, crate::response::invalid_proxy_target()).await;
        assert_eq!(untouched.headers()[CONTENT_TYPE], "application/json");
    }

    /// An answer that lists a session's services is as long as the list,
    /// and it is put in AWS's shape whole all the same.
    #[tokio::test]
    async fn the_axum_form_keeps_an_answer_of_any_length() {
        let services: Vec<_> = (0..2000)
            .map(|n| {
                crate::connect::ServiceChoice::for_connection(
                    &format!("svc-{n:04}"),
                    "aws",
                    Some(format!("the account of team {n:04}")),
                )
            })
            .collect();
        let resp = crate::response::multiple_services_axum(&services);
        let resp = readable_axum(Some(Shape::Ec2), resp).await;
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        assert_eq!(resp.headers()[CONTENT_TYPE], "text/xml");
        let body = own_answer_bytes(resp.into_body()).await;
        let body = String::from_utf8(body.to_vec()).unwrap();
        assert!(body.contains("<Code>multiple_services</Code>"), "{body}");
    }
}
