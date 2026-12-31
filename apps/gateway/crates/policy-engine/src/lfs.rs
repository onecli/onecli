//! Git LFS batch operation classification (fail-closed).
//!
//! A Git LFS batch request (`POST …/info/lfs/objects/batch`) asks either to
//! download objects or to upload them, and only its body says which:
//! `{"operation": "download" | "upload", "objects": [...]}`. Catalog tools
//! tagged with `lfsOps` discriminate on that body, on LFS batch requests
//! only: the git clone tool takes a download, the git push tool takes an
//! upload. On every other path of those tools (the git pack services, LFS
//! locks) the tag does nothing.
//!
//! This is the Rust twin of the API's
//! `packages/api/src/services/policy-translation/lfs.ts`. The two ports MUST
//! stay byte-locked (the shared corpus pins them).
//!
//! FAIL-CLOSED LAW - every doubtful input classifies as `Upload`:
//! - missing / empty body, or one that is not a JSON object
//! - not EXACTLY ONE literal top-level `"operation"` key (duplicate keys are
//!   a parser differential, and so is an escape inside a top-level key)
//! - an operation other than the string `"download"`
//!
//! A URL query string, and a body the gateway could only read in part, also
//! classify as `Upload` (the caller's rule, as for GraphQL).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LfsOpKind {
    Download,
    Upload,
}

impl LfsOpKind {
    /// The catalog's `lfsOps` value for this kind.
    pub fn as_catalog_str(self) -> &'static str {
        match self {
            LfsOpKind::Download => "download",
            LfsOpKind::Upload => "upload",
        }
    }
}

/// Is this path (its query stripped) a Git LFS batch request? Only there
/// does a tool's `lfsOps` apply.
pub fn is_lfs_batch_path(path: &str) -> bool {
    common::git::lfs(path).is_some_and(|lfs| lfs.endpoint == common::git::LFS_BATCH)
}

/// Classify a Git LFS batch body: `Download` only for a body that provably
/// asks to download (its one literal top-level `"operation"` key, as every
/// JSON parser reads it), `Upload` for everything else. The approval card
/// reads the operation the same way (`summary`'s `git.rs`).
pub fn classify_lfs_batch_body(body: Option<&[u8]>) -> LfsOpKind {
    match body
        .and_then(|bytes| common::json::sole_string_field(bytes, "operation"))
        .as_deref()
    {
        Some("download") => LfsOpKind::Download,
        _ => LfsOpKind::Upload,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The Rust twin of `lfs.test.ts`: the same cases, so the two ports
    // cannot drift.

    fn kind(body: Option<&str>) -> LfsOpKind {
        classify_lfs_batch_body(body.map(str::as_bytes))
    }

    #[test]
    fn reads_a_download_only_when_the_body_provably_asks_for_one() {
        assert_eq!(
            kind(Some(
                r#"{"operation":"download","objects":[{"oid":"a","size":1}]}"#
            )),
            LfsOpKind::Download
        );
        assert_eq!(
            kind(Some(r#"{ "operation" : "download" }"#)),
            LfsOpKind::Download
        );
    }

    #[test]
    fn reads_everything_else_as_an_upload() {
        for body in [
            None,
            Some(""),
            Some("not json"),
            Some("[]"),
            Some(r#""download""#),
            Some(r#"{"operation":"upload"}"#),
            Some(r#"{"operation":"DOWNLOAD"}"#),
            Some(r#"{"operation":["download"]}"#),
            Some(r#"{"objects":[]}"#),
            Some(r#"{"operation":"download","operation":"upload"}"#),
            Some(r#"{"operation":"upload","operation":"download"}"#),
            Some(r#"{"operatio\u006e":"download"}"#),
            Some(r#"{"operation":"download","x\"y":1}"#),
            Some(r#"{"operation":"download""#),
        ] {
            assert_eq!(kind(body), LfsOpKind::Upload, "{body:?}");
        }
    }

    #[test]
    fn is_not_fooled_by_a_nested_operation_key() {
        assert_eq!(
            kind(Some(
                r#"{"ref":{"operation":"download"},"operation":"upload"}"#
            )),
            LfsOpKind::Upload
        );
        assert_eq!(
            kind(Some(
                r#"{"ref":{"operation":"upload"},"operation":"download"}"#
            )),
            LfsOpKind::Download
        );
    }

    #[test]
    fn the_batch_endpoint_under_any_repository_path() {
        assert!(is_lfs_batch_path("/acme/web.git/info/lfs/objects/batch"));
        assert!(is_lfs_batch_path("/g/sub/web/info/lfs/objects/batch?x=1"));
        assert!(!is_lfs_batch_path("/acme/web.git/info/lfs/locks"));
        assert!(!is_lfs_batch_path("/acme/web.git/git-upload-pack"));
        // A repository path may hold `/info/lfs/` itself: the batch is still
        // one, so its body is still read.
        assert!(is_lfs_batch_path("/info/lfs/info/lfs/objects/batch"));
        assert!(is_lfs_batch_path(
            "/acme/web.git/info/lfs/x/info/lfs/objects/batch"
        ));
    }
}
