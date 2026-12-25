//! Renewing the token of a remote MCP server connection.
//!
//! Every other refresh goes to an endpoint the registry fixes. Here the
//! endpoint and the client are the connection's own, found by discovery when
//! a person connected the server. They are read from the sealed credential
//! only, and the endpoint is dialed like any destination an agent names:
//! through the egress guard, over `https`, and with no redirect followed, so
//! a server cannot turn a renewal into a request inside the network.
//!
//! The caller ([`crate::refresh`]) holds the connection's lock and stores the
//! result.

use anyhow::Context as _;
use serde_json::Value;

/// How much of a token endpoint's answer is read. A token response is a few
/// kilobytes at most.
const ANSWER_LIMIT: usize = 256 * 1024;

/// What a renewal produced. `Debug` is left out: it holds tokens.
pub(crate) struct Renewed {
    pub access_token: String,
    /// `None` when the server did not say: the token is used until refused.
    pub expires_at: Option<i64>,
    /// The next refresh token, when the server rotates them.
    pub refresh_token: Option<String>,
}

/// What a renewal needs of the sealed credential. The client is a public
/// one: its id alone, with no secret.
#[derive(Debug, PartialEq, Eq)]
struct Client<'a> {
    token_endpoint: &'a str,
    id: &'a str,
    /// The server the token is for (RFC 8707).
    resource: &'a str,
}

impl<'a> Client<'a> {
    fn of(creds: &'a Value) -> anyhow::Result<Self> {
        let text = |key: &str| {
            creds
                .get(key)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
        };
        Ok(Self {
            token_endpoint: text("token_endpoint")
                .context("the connection has no token endpoint")?,
            id: text("client_id").context("the connection has no client id")?,
            resource: text("resource").context("the connection has no resource")?,
        })
    }
}

/// Exchange `refresh_token` at the connection's own token endpoint. A refusal
/// only a reconnect can fix is an [`apps::CredentialRevoked`].
pub(crate) async fn renew(refresh_token: &str, creds: &Value) -> anyhow::Result<Renewed> {
    let client = Client::of(creds)?;
    let http = guarded_client(client.token_endpoint).await?;
    exchange(&http, &client, refresh_token).await
}

/// A client for one request to `url`, after the checks every forwarded
/// request gets. Its resolver refuses private addresses.
async fn guarded_client(url: &str) -> anyhow::Result<reqwest::Client> {
    let parsed = reqwest::Url::parse(url).context("the token endpoint is not a URL")?;
    if parsed.scheme() != "https" {
        anyhow::bail!("the token endpoint is not https");
    }
    let host = parsed
        .host_str()
        .context("the token endpoint has no host")?;
    let authority = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    };
    let refused = || anyhow::anyhow!("the token endpoint is not a public address");
    crate::egress::check_url(crate::egress::policy(), url).map_err(|_| refused())?;
    crate::egress::check_own_store(&authority, 443)
        .await
        .map_err(|_| refused())?;
    if crate::egress::env_proxy_configured() {
        crate::egress::check_host_via_proxy(&authority)
            .await
            .map_err(|_| refused())?;
    }
    reqwest::Client::builder()
        .dns_resolver(crate::egress::resolver())
        .redirect(reqwest::redirect::Policy::none())
        .timeout(apps::REFRESH_REQUEST_TIMEOUT)
        .build()
        .context("building the token client")
}

async fn exchange(
    http: &reqwest::Client,
    client: &Client<'_>,
    refresh_token: &str,
) -> anyhow::Result<Renewed> {
    let form = [
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
        ("client_id", client.id),
        ("resource", client.resource),
    ];
    // reqwest's error names the URL, which holds nothing secret here, but the
    // endpoint is a stranger's: its text is kept out of the log.
    let response = http
        .post(client.token_endpoint)
        .header(hyper::header::ACCEPT, "application/json")
        .form(&form)
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("the token endpoint did not answer"))?;
    let status = response.status();
    let body = read_answer(response).await?;

    if !status.is_success() {
        return Err(apps::connection_token_refusal(status, &body));
    }
    let text = |key: &str| {
        body.get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && value.trim() == *value)
    };
    let bearer = body.get("token_type").is_none_or(|kind| {
        kind.as_str()
            .is_some_and(|kind| kind.eq_ignore_ascii_case("bearer"))
    });
    let access_token = match text("access_token") {
        Some(token) if bearer => token.to_string(),
        // Some servers refuse with a 200 and an `error`.
        _ => return Err(apps::connection_token_refusal(status, &body)),
    };
    let expires_at = body
        .get("expires_in")
        .and_then(Value::as_i64)
        .filter(|seconds| *seconds > 0)
        .and_then(|seconds| crate::refresh::now_secs().checked_add(seconds));
    Ok(Renewed {
        access_token,
        expires_at,
        refresh_token: text("refresh_token").map(str::to_string),
    })
}

/// The answer's JSON, or `Null` when it is not JSON, so the status decides.
async fn read_answer(mut response: reqwest::Response) -> anyhow::Result<Value> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow::anyhow!("the token endpoint's answer was cut"))?
    {
        if bytes.len() + chunk.len() > ANSWER_LIMIT {
            anyhow::bail!("the token endpoint's answer is too long");
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    fn creds() -> Value {
        json!({
            "token_endpoint": "https://auth.example.com/token",
            "client_id": "client 1",
            "resource": "https://mcp.example.com/mcp",
        })
    }

    /// Answer one request with `status` and `body`; the request as read.
    async fn token_endpoint(
        status: &'static str,
        body: Value,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let url = format!("http://{}/token", listener.local_addr().expect("addr"));
        let served = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let mut request = String::new();
            let mut buffer = [0_u8; 4096];
            loop {
                let read = stream.read(&mut buffer).await.expect("read");
                request.push_str(&String::from_utf8_lossy(&buffer[..read]));
                let Some((head, sent)) = request.split_once("\r\n\r\n") else {
                    continue;
                };
                let length = head
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())?
                    })
                    .unwrap_or(0);
                if sent.len() >= length {
                    break;
                }
            }
            let body = body.to_string();
            let answer = format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nlocation: https://elsewhere.example/\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(answer.as_bytes()).await.expect("write");
            request
        });
        (url, served)
    }

    async fn renew_at(url: &str, creds: &Value) -> anyhow::Result<Renewed> {
        let client = Client {
            token_endpoint: url,
            ..Client::of(creds)?
        };
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("client");
        exchange(&http, &client, "rt-1").await
    }

    #[tokio::test]
    async fn a_renewal_sends_the_client_id_and_the_resource() {
        let (url, served) = token_endpoint(
            "200 OK",
            json!({"access_token": "at-2", "refresh_token": "rt-2", "expires_in": 60, "token_type": "bearer"}),
        )
        .await;
        let renewed = renew_at(&url, &creds()).await.expect("renewed");
        assert_eq!(renewed.access_token, "at-2");
        assert_eq!(renewed.refresh_token.as_deref(), Some("rt-2"));
        let left = renewed.expires_at.expect("an expiry") - crate::refresh::now_secs();
        assert!((55..=60).contains(&left), "{left}");

        let request = served.await.expect("served");
        assert!(request.contains("grant_type=refresh_token"), "{request}");
        assert!(request.contains("refresh_token=rt-1"), "{request}");
        assert!(request.contains("client_id=client+1"), "{request}");
        assert!(
            request.contains("resource=https%3A%2F%2Fmcp.example.com%2Fmcp"),
            "{request}"
        );
        assert!(
            !request.to_lowercase().contains("authorization:"),
            "{request}"
        );
    }

    /// No lifetime given and no new refresh token: neither is made up.
    #[tokio::test]
    async fn a_bare_answer_gives_no_expiry_and_no_new_refresh_token() {
        let (url, _served) = token_endpoint("200 OK", json!({"access_token": "at-2"})).await;
        let renewed = renew_at(&url, &creds()).await.expect("renewed");
        assert_eq!(renewed.expires_at, None);
        assert_eq!(renewed.refresh_token, None);
    }

    #[tokio::test]
    async fn only_a_dead_credential_needs_a_reconnect() {
        for (status, body, dead) in [
            ("400 Bad Request", json!({"error": "invalid_grant"}), true),
            ("401 Unauthorized", json!({"error": "invalid_client"}), true),
            (
                "400 Bad Request",
                json!({"error": "invalid_request"}),
                false,
            ),
            ("503 Service Unavailable", json!({}), false),
            ("302 Found", json!({}), false),
            ("200 OK", json!({"access_token": ""}), false),
            (
                "200 OK",
                json!({"access_token": "a", "token_type": "mac"}),
                false,
            ),
        ] {
            let (url, _served) = token_endpoint(status, body.clone()).await;
            let error = renew_at(&url, &creds()).await.err().expect("a refusal");
            assert_eq!(
                error.is::<apps::CredentialRevoked>(),
                dead,
                "{status} {body}: {error}"
            );
        }
    }

    #[tokio::test]
    async fn a_private_or_plain_endpoint_is_never_dialed() {
        for url in [
            "http://auth.example.com/token",
            "https://10.0.0.1/token",
            "https://169.254.169.254/token",
            "https://[::1]/token",
            "not a url",
        ] {
            assert!(guarded_client(url).await.is_err(), "{url}");
        }
        assert!(guarded_client("https://auth.example.com/token")
            .await
            .is_ok());
    }

    #[test]
    fn a_credential_that_does_not_say_how_to_renew_is_refused() {
        for missing in ["token_endpoint", "client_id", "resource"] {
            let mut broken = creds();
            broken[missing] = Value::Null;
            assert!(Client::of(&broken).is_err(), "{missing}");
        }
    }
}
