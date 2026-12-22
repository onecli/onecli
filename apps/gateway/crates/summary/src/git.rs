//! Git over HTTP (any host): a push (`git-receive-pack`) or a clone/fetch
//! (`git-upload-pack`) carries a pkt-line header followed by a binary PACK.
//! Shown raw it is noise ("00b50000…PACK�x…"), so the approval card says
//! what the request does instead: which branches a push creates, updates or
//! deletes, which repository a clone reads, and what a Git LFS transfer
//! moves. The PACK is never rendered.

use common::git::{Lfs, PackService, LFS_BATCH, LFS_LOCK_CHECK};
use serde_json::Value;

use super::{human_size, one_line, parse_json, ApprovalSummary, SummaryRequest, MAX_VALUE_LEN};

/// Cap on listed ref updates; a push of hundreds of tags stays readable.
const MAX_REFS: usize = 10;

/// `Some` for a git smart-HTTP or Git LFS request, whatever the provider.
/// The request is read by `common::git`, as the rules and approvals read it.
pub(super) fn summarize(req: &SummaryRequest<'_>) -> Option<ApprovalSummary> {
    if let Some(request) = common::git::lfs(req.path) {
        return lfs(req, request);
    }
    let git = common::git::smart_http(req.method, req.path)?;
    Some(match (git.service, git.discovery) {
        (PackService::UploadPack, _) => card("Git clone / fetch", git.repo),
        (PackService::ReceivePack, true) => {
            let mut s = card("Git push", git.repo);
            s.push("Step", "Reads the branches before the push");
            s
        }
        (PackService::ReceivePack, false) => push(req, git.repo),
    })
}

/// The push itself: the branches it creates, updates or deletes.
fn push(req: &SummaryRequest<'_>, repo: &str) -> ApprovalSummary {
    let mut s = card("Git push", repo);
    let updates = req.body.map(ref_updates).unwrap_or_default();
    if updates.is_empty() {
        s.push("Changes", "Pushes commits to the repository");
    }
    for update in updates.iter().take(MAX_REFS) {
        s.push(update.label(), update.target());
    }
    if updates.len() > MAX_REFS {
        s.push("More", format!("{} more refs", updates.len() - MAX_REFS));
    }
    s
}

/// A Git LFS request: a batch of files to move, or a file lock.
fn lfs(req: &SummaryRequest<'_>, request: Lfs<'_>) -> Option<ApprovalSummary> {
    let body = req.body.and_then(parse_json);
    let field = |name: &str| body.as_ref().and_then(|b| b.get(name));
    let mut rows: Vec<(&str, String)> = Vec::new();
    let action = match (req.method_upper().as_str(), request.endpoint) {
        ("POST", LFS_BATCH) => {
            if let Some(objects) = field("objects").and_then(Value::as_array) {
                rows.push(("Files", count(objects.len(), "file")));
                // No total when a size is missing or the sum does not fit.
                let total = objects.iter().try_fold(0u64, |total, o| {
                    total.checked_add(o.get("size").and_then(Value::as_u64)?)
                });
                if let Some(total) = total {
                    rows.push((
                        "Size",
                        human_size(usize::try_from(total).unwrap_or(usize::MAX)),
                    ));
                }
            }
            // Named only as the rule reads it (`common::json`), so a body
            // a parser could read either way is never called a download.
            match req
                .body
                .and_then(|b| common::json::sole_string_field(b, "operation"))
                .as_deref()
            {
                Some("download") => "Git LFS download",
                Some("upload") => "Git LFS upload",
                _ => "Git LFS transfer",
            }
        }
        ("GET", "locks") => "Git LFS list locks",
        ("POST", "locks") => {
            if let Some(file) = field("path").and_then(Value::as_str) {
                rows.push(("File", file.to_string()));
            }
            "Git LFS lock"
        }
        ("POST", LFS_LOCK_CHECK) => "Git LFS lock check",
        ("POST", unlock) => {
            let id = unlock.strip_prefix("locks/")?.strip_suffix("/unlock")?;
            rows.push(("Lock", id.to_string()));
            if field("force").and_then(Value::as_bool) == Some(true) {
                rows.push(("Force", "Removes another person's lock".to_string()));
            }
            "Git LFS unlock"
        }
        _ => return None,
    };
    let mut s = card(action, request.repo);
    if let Some(branch) = field("ref")
        .and_then(|r| r.get("name"))
        .and_then(Value::as_str)
    {
        s.push(
            "Branch",
            branch.strip_prefix("refs/heads/").unwrap_or(branch),
        );
    }
    for (label, value) in rows {
        s.push(label, value);
    }
    Some(s)
}

/// "1 file", "3 files".
fn count(n: usize, word: &str) -> String {
    if n == 1 {
        format!("1 {word}")
    } else {
        format!("{n} {word}s")
    }
}

/// A card for `action` on `repo`, the repository as `common::git` reads it:
/// `owner/repo` on GitHub and Bitbucket, `group/sub/repo` on GitLab.
fn card(action: &str, repo: &str) -> ApprovalSummary {
    let mut s = ApprovalSummary::new(action);
    s.push("Repository", repo);
    s
}

#[derive(Debug, PartialEq, Eq)]
enum RefUpdate {
    Create(String),
    Update(String),
    Delete(String),
}

impl RefUpdate {
    fn label(&self) -> &'static str {
        match self {
            Self::Create(_) => "Creates",
            Self::Update(_) => "Updates",
            Self::Delete(_) => "Deletes",
        }
    }

    fn target(&self) -> String {
        let name = match self {
            Self::Create(r) | Self::Update(r) | Self::Delete(r) => r,
        };
        let name = one_line(name, MAX_VALUE_LEN);
        if let Some(branch) = name.strip_prefix("refs/heads/") {
            format!("branch {branch}")
        } else if let Some(tag) = name.strip_prefix("refs/tags/") {
            format!("tag {tag}")
        } else {
            name
        }
    }
}

/// The refs a push changes, read by `common::git::push_commands`.
fn ref_updates(body: &[u8]) -> Vec<RefUpdate> {
    common::git::push_commands(body)
        .commands
        .iter()
        .map(|c| {
            let name = c.name.to_string();
            if c.creates() {
                RefUpdate::Create(name)
            } else if c.deletes() {
                RefUpdate::Delete(name)
            } else {
                RefUpdate::Update(name)
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ZERO: &str = "0000000000000000000000000000000000000000";

    fn pkt(line: &str) -> Vec<u8> {
        let mut v = format!("{:04x}", line.len() + 4).into_bytes();
        v.extend_from_slice(line.as_bytes());
        v
    }

    fn req<'a>(method: &'a str, path: &'a str, body: &'a [u8]) -> SummaryRequest<'a> {
        SummaryRequest {
            method,
            path,
            content_type: Some("application/x-git-receive-pack-request"),
            body: Some(body),
        }
    }

    fn push(path: &str, body: &[u8]) -> ApprovalSummary {
        summarize(&req("POST", path, body)).expect("a push is summarized")
    }

    fn rows(s: &ApprovalSummary) -> Vec<(String, String)> {
        s.details
            .iter()
            .map(|d| (d.label.clone(), d.value.clone()))
            .collect()
    }

    #[test]
    fn push_shows_branch_not_pack_bytes() {
        let new = "f5a170a5ef59d345bf477809b746955e15ad8442";
        let mut body = pkt(&format!(
            "{ZERO} {new} refs/heads/feature-x\0report-status-v2 side-band-64k"
        ));
        body.extend_from_slice(b"0000PACK\x00\x00\x00\x02\x9c\xff\x01binary");
        let s = push("/acme/web.git/git-receive-pack", &body);
        assert_eq!(s.action, "Git push");
        assert_eq!(
            rows(&s),
            vec![
                ("Repository".into(), "acme/web".into()),
                ("Creates".into(), "branch feature-x".into()),
            ]
        );
        let text = s.render_text();
        assert!(!text.contains("PACK"));
        assert!(!text.contains(new));
    }

    #[test]
    fn update_and_delete_are_named() {
        let a = "1".repeat(40);
        let b = "2".repeat(40);
        let mut body = pkt(&format!("{a} {b} refs/heads/main\0caps"));
        body.extend(pkt(&format!("{a} {ZERO} refs/tags/v1")));
        body.extend_from_slice(b"0000PACK");
        let s = push("/o/r/git-receive-pack", &body);
        assert_eq!(
            rows(&s)[1..],
            [
                ("Updates".into(), "branch main".into()),
                ("Deletes".into(), "tag v1".into()),
            ]
        );
    }

    /// A SHA-256 repository writes 64-digit ids; a shallow clone's push
    /// leads with `shallow <oid>` lines before its commands.
    #[test]
    fn sha256_ids_and_shallow_lines_are_read() {
        let zero = "0".repeat(64);
        let new = "a".repeat(64);
        let mut body = pkt(&format!("shallow {}", "b".repeat(40)));
        body.extend(pkt(&format!("{zero} {new} refs/heads/feature-x\0caps")));
        body.extend_from_slice(b"0000PACK");
        let s = push("/o/r.git/git-receive-pack", &body);
        assert_eq!(rows(&s)[1], ("Creates".into(), "branch feature-x".into()));
    }

    #[test]
    fn a_long_push_lists_the_first_refs_and_counts_the_rest() {
        let mut body = Vec::new();
        for i in 0..MAX_REFS + 3 {
            body.extend(pkt(&format!("{ZERO} {} refs/tags/v{i}", "1".repeat(40))));
        }
        body.extend_from_slice(b"0000PACK");
        let s = push("/o/r/git-receive-pack", &body);
        assert_eq!(s.details.len(), 1 + MAX_REFS + 1);
        assert_eq!(
            rows(&s).last().unwrap(),
            &("More".into(), "3 more refs".into())
        );
    }

    #[test]
    fn a_ref_name_reads_on_one_line() {
        let body = pkt(&format!("{ZERO} {} refs/heads/a\tb\rc", "1".repeat(40)));
        let s = push("/o/r/git-receive-pack", &body);
        assert_eq!(rows(&s)[1], ("Creates".into(), "branch a b c".into()));
    }

    #[test]
    fn unparseable_push_still_never_shows_bytes() {
        for body in [&b"\x00\x01PACK garbage"[..], b"+04a"] {
            let s = push("/o/r.git/git-receive-pack", body);
            assert_eq!(
                rows(&s),
                vec![
                    ("Repository".into(), "o/r".into()),
                    ("Changes".into(), "Pushes commits to the repository".into()),
                ]
            );
        }
    }

    /// GitLab nests projects in subgroups: the repository is the whole path.
    #[test]
    fn the_repository_is_every_segment_before_the_service() {
        let s = summarize(&req("POST", "/group/sub/web.git/git-upload-pack", b"")).unwrap();
        assert_eq!(s.action, "Git clone / fetch");
        assert_eq!(
            rows(&s),
            vec![("Repository".into(), "group/sub/web".into())]
        );
    }

    #[test]
    fn a_ref_discovery_is_named_for_its_operation() {
        let clone = summarize(&req(
            "GET",
            "/acme/web.git/info/refs?service=git-upload-pack",
            b"",
        ))
        .unwrap();
        assert_eq!(clone.action, "Git clone / fetch");
        assert_eq!(rows(&clone), vec![("Repository".into(), "acme/web".into())]);

        let push = summarize(&req(
            "GET",
            "/acme/web.git/info/refs?service=git-receive-pack",
            b"",
        ))
        .unwrap();
        assert_eq!(push.action, "Git push");
        assert_eq!(
            rows(&push),
            vec![
                ("Repository".into(), "acme/web".into()),
                ("Step".into(), "Reads the branches before the push".into()),
            ]
        );
    }

    #[test]
    fn an_lfs_batch_says_which_way_and_how_much() {
        let body = br#"{"operation":"download","ref":{"name":"refs/heads/main"},
            "objects":[{"oid":"a","size":1048576},{"oid":"b","size":2097152}]}"#;
        let s = summarize(&req("POST", "/acme/web.git/info/lfs/objects/batch", body)).unwrap();
        assert_eq!(s.action, "Git LFS download");
        assert_eq!(
            rows(&s),
            vec![
                ("Repository".into(), "acme/web".into()),
                ("Branch".into(), "main".into()),
                ("Files".into(), "2 files".into()),
                ("Size".into(), "3.0 MB".into()),
            ]
        );
        let up = br#"{"operation":"upload","objects":[{"oid":"a","size":10}]}"#;
        let s = summarize(&req("POST", "/acme/web.git/info/lfs/objects/batch", up)).unwrap();
        assert_eq!(s.action, "Git LFS upload");
        assert!(rows(&s).contains(&("Files".into(), "1 file".into())));
        // A body that cannot be read says so in the title, and names no files.
        let s = summarize(&req(
            "POST",
            "/acme/web.git/info/lfs/objects/batch",
            b"{\"oper",
        ))
        .unwrap();
        assert_eq!(s.action, "Git LFS transfer");
        assert_eq!(rows(&s), vec![("Repository".into(), "acme/web".into())]);
        // So does one a parser could read either way.
        let twice = br#"{"operation":"upload","operation":"download","objects":[]}"#;
        let s = summarize(&req("POST", "/acme/web.git/info/lfs/objects/batch", twice)).unwrap();
        assert_eq!(s.action, "Git LFS transfer");
        // Sizes whose sum does not fit give no total.
        let huge = br#"{"operation":"upload",
            "objects":[{"oid":"a","size":18446744073709551615},{"oid":"b","size":1}]}"#;
        let s = summarize(&req("POST", "/acme/web.git/info/lfs/objects/batch", huge)).unwrap();
        assert_eq!(
            rows(&s),
            vec![
                ("Repository".into(), "acme/web".into()),
                ("Files".into(), "2 files".into()),
            ]
        );
    }

    #[test]
    fn lfs_locks_are_named() {
        let lock = summarize(&req(
            "POST",
            "/acme/web.git/info/lfs/locks",
            br#"{"path":"art/logo.psd","ref":{"name":"refs/heads/main"}}"#,
        ))
        .unwrap();
        assert_eq!(lock.action, "Git LFS lock");
        assert_eq!(
            rows(&lock),
            vec![
                ("Repository".into(), "acme/web".into()),
                ("Branch".into(), "main".into()),
                ("File".into(), "art/logo.psd".into()),
            ]
        );
        let unlock = summarize(&req(
            "POST",
            "/acme/web.git/info/lfs/locks/42/unlock",
            br#"{"force":true}"#,
        ))
        .unwrap();
        assert_eq!(unlock.action, "Git LFS unlock");
        assert!(rows(&unlock).contains(&("Lock".into(), "42".into())));
        assert!(rows(&unlock).iter().any(|(label, _)| label == "Force"));
        for (method, path, action) in [
            ("GET", "/acme/web.git/info/lfs/locks", "Git LFS list locks"),
            (
                "POST",
                "/acme/web.git/info/lfs/locks/verify",
                "Git LFS lock check",
            ),
        ] {
            assert_eq!(summarize(&req(method, path, b"")).unwrap().action, action);
        }
    }

    #[test]
    fn anything_else_is_not_ours() {
        for (method, path) in [
            ("GET", "/o/r.git/git-receive-pack"),
            ("GET", "/o/r.git/info/refs"),
            ("GET", "/o/r.git/info/refs?service=git-upload-archive"),
            (
                "GET",
                "/o/r.git/info/refs?service=unknown&service=git-receive-pack",
            ),
            ("POST", "/2.0/repositories/o/r/pullrequests"),
            ("PUT", "/o/r.git/info/lfs/objects/batch"),
            ("POST", "/o/r.git/info/lfs/locks/42"),
        ] {
            assert!(
                summarize(&req(method, path, b"{}")).is_none(),
                "{method} {path}"
            );
        }
    }
}
