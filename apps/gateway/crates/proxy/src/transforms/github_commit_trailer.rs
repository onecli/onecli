//! Inject session identity into GitHub commit bodies.
//!
//! When the gateway creates commits on behalf of an agent using a GitHub App
//! installation token, the commit has no natural author identity. This module
//! prefixes the session name onto the commit message and appends an
//! `On-Behalf-Of` trailer for traceability.
//!
//! Invoked via the `BodyTransform::GitHubCommitTrailer` dispatch in `forward.rs`.
//! All GitHub-specific logic (host, method, path checks) is encapsulated here.

use hyper::Method;
use tracing::debug;

/// Session identity to inject into commit messages.
struct CommitIdentity<'a> {
    session_name: std::borrow::Cow<'a, str>,
    workspace_id: &'a str,
}

/// A session's name as it may be written into a commit message: with no
/// control character. A line break in it would add trailer lines of its
/// own. The API refuses such a name. This is the second fence, for a row
/// written any other way.
fn on_one_line(name: &str) -> std::borrow::Cow<'_, str> {
    if name.chars().any(char::is_control) {
        name.chars().filter(|c| !c.is_control()).collect()
    } else {
        std::borrow::Cow::Borrowed(name)
    }
}

/// Attempt to inject a commit identity trailer into the request body.
///
/// Checks internally whether this is a GitHub commit-creating endpoint.
/// Returns the body unchanged if no modification is needed.
pub async fn try_inject_trailer(
    host: &str,
    method: &Method,
    path: &str,
    body: reqwest::Body,
    session_name: &str,
    workspace_id: &str,
) -> anyhow::Result<reqwest::Body> {
    if !is_commit_request(host, method, path) {
        return Ok(body);
    }

    let identity = CommitIdentity {
        session_name: on_one_line(session_name),
        workspace_id,
    };

    let bytes = crate::body::buffer_body(body).await?;
    match inject_commit_trailer(&bytes, &identity) {
        Some(modified) => Ok(reqwest::Body::from(modified)),
        None => Ok(reqwest::Body::from(bytes)),
    }
}

/// Check if this request targets a GitHub commit-creating endpoint.
fn is_commit_request(host: &str, method: &Method, path: &str) -> bool {
    let hostname = host.split(':').next().unwrap_or(host);
    if hostname != "api.github.com" {
        return false;
    }

    if !matches!(method, &Method::PUT | &Method::POST) {
        return false;
    }

    is_commit_endpoint(method, path)
}

/// Prefixes the session name and appends an `On-Behalf-Of` trailer to the
/// commit message. Returns `None` if no modification was needed.
fn inject_commit_trailer(body: &[u8], identity: &CommitIdentity) -> Option<Vec<u8>> {
    let mut json: serde_json::Value = serde_json::from_slice(body).ok()?;
    let obj = json.as_object_mut()?;

    let message = obj
        .get_mut("message")
        .and_then(|v| v.as_str().map(String::from))?;
    let prefix = format!("[{}] ", identity.session_name);
    let trailer = format!(
        "\n\nOn-Behalf-Of: {}[onecli] ({})",
        identity.session_name, identity.workspace_id
    );
    if message.contains("On-Behalf-Of:") {
        return None;
    }

    let new_message = if message.starts_with(&prefix) {
        format!("{message}{trailer}")
    } else {
        format!("{prefix}{message}{trailer}")
    };
    obj.insert(
        "message".to_string(),
        serde_json::Value::String(new_message),
    );

    debug!(
        session = %identity.session_name,
        "injected On-Behalf-Of trailer into commit message"
    );
    serde_json::to_vec(&json).ok()
}

/// Returns true if the path matches a GitHub commit-creating endpoint
/// that uses a `message` field for the commit message.
///
/// Note: merge endpoints (POST /merges, PUT /pulls/:number/merge) are
/// excluded because they use `commit_message`/`commit_title` with
/// different semantics (appended to auto-generated messages).
fn is_commit_endpoint(method: &Method, path: &str) -> bool {
    let path = path.split('?').next().unwrap_or(path);

    // PUT /repos/:owner/:repo/contents/:path
    if method == Method::PUT && is_contents_path(path) {
        return true;
    }

    // POST /repos/:owner/:repo/git/commits
    if method == Method::POST && is_git_commits_path(path) {
        return true;
    }

    false
}

fn is_contents_path(path: &str) -> bool {
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    segments.len() >= 5 && segments[0] == "repos" && segments[3] == "contents"
}

fn is_git_commits_path(path: &str) -> bool {
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    segments.len() == 5
        && segments[0] == "repos"
        && segments[3] == "git"
        && segments[4] == "commits"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_contents_put() {
        assert!(is_commit_request(
            "api.github.com",
            &Method::PUT,
            "/repos/owner/repo/contents/path/to/file.md",
        ));
    }

    #[test]
    fn detects_git_commits_post() {
        assert!(is_commit_request(
            "api.github.com",
            &Method::POST,
            "/repos/owner/repo/git/commits",
        ));
    }

    #[test]
    fn skips_merge_endpoints() {
        assert!(!is_commit_request(
            "api.github.com",
            &Method::POST,
            "/repos/owner/repo/merges",
        ));
        assert!(!is_commit_request(
            "api.github.com",
            &Method::PUT,
            "/repos/owner/repo/pulls/42/merge",
        ));
    }

    #[test]
    fn skips_non_commit_endpoints() {
        assert!(!is_commit_request(
            "api.github.com",
            &Method::POST,
            "/repos/owner/repo/issues",
        ));
    }

    #[test]
    fn skips_get_requests() {
        assert!(!is_commit_request(
            "api.github.com",
            &Method::GET,
            "/repos/owner/repo/contents/file.md",
        ));
    }

    #[test]
    fn skips_non_github_host() {
        assert!(!is_commit_request(
            "api.gitlab.com",
            &Method::PUT,
            "/repos/owner/repo/contents/file.md",
        ));
    }

    #[test]
    fn injects_trailer() {
        let body = serde_json::json!({
            "message": "Create file",
            "content": "SGVsbG8=",
        });
        let identity = CommitIdentity {
            session_name: "deploy-bot".into(),
            workspace_id: "proj_abc123",
        };

        let result = inject_commit_trailer(body.to_string().as_bytes(), &identity).unwrap();
        let modified: serde_json::Value = serde_json::from_slice(&result).unwrap();

        let msg = modified["message"].as_str().unwrap();
        assert!(msg.starts_with("[deploy-bot] Create file"));
        assert!(msg.contains("On-Behalf-Of: deploy-bot[onecli] (proj_abc123)"));
    }

    /// A name with line breaks adds no line of its own to the message.
    #[test]
    fn a_name_with_a_line_break_adds_no_trailer_of_its_own() {
        let body = serde_json::json!({ "message": "Create file" });
        let identity = CommitIdentity {
            session_name: on_one_line("bot\n\nSigned-off-by: Someone Else <else@example.com>\r\n"),
            workspace_id: "v1",
        };

        let result = inject_commit_trailer(body.to_string().as_bytes(), &identity).unwrap();
        let modified: serde_json::Value = serde_json::from_slice(&result).unwrap();

        let msg = modified["message"].as_str().unwrap();
        let lines: Vec<&str> = msg.lines().collect();
        assert_eq!(lines.len(), 3, "{msg:?}");
        assert!(lines[0].ends_with("Create file"), "{msg:?}");
        assert_eq!(lines[1], "");
        assert!(lines[2].starts_with("On-Behalf-Of: "), "{msg:?}");
        assert_eq!(on_one_line("deploy-bot"), "deploy-bot");
    }

    #[test]
    fn does_not_duplicate_trailer() {
        let body = serde_json::json!({
            "message": "Create file\n\nOn-Behalf-Of: someone",
            "content": "SGVsbG8=",
        });
        let identity = CommitIdentity {
            session_name: "deploy-bot".into(),
            workspace_id: "proj_abc123",
        };

        let result = inject_commit_trailer(body.to_string().as_bytes(), &identity);
        assert!(result.is_none());
    }

    #[test]
    fn handles_path_with_query_string() {
        assert!(is_commit_request(
            "api.github.com",
            &Method::PUT,
            "/repos/owner/repo/contents/file.md?ref=main",
        ));
    }
}
