//! git's clone, fetch and push, as approvals see them.
//!
//! Each is several requests to one repository (`common::git`): a ref
//! discovery, then one or more pack requests. A permission set to ask holds
//! each of them, so before this a push took two approvals and a clone
//! three. A person approves an operation, so one approval should cover it:
//!
//! - A push's ref discovery (`info/refs?service=git-receive-pack`) is held
//!   by the push's rule (`policy::matches_request`), but it only reads the
//!   refs, as a clone's discovery does. It goes without a hold when that
//!   read would ([`Pass::RefDiscovery`]), or when a clone or fetch of the
//!   repository was just approved. The push itself, the `POST`, is still
//!   held, with its own card.
//! - Before a large push (over `http.postBuffer`), git sends a probe: a
//!   `POST` to `git-receive-pack` with an empty command list, which changes
//!   nothing. It goes without a hold ([`Pass::PushProbe`]), so the push
//!   itself is the one held.
//! - An approved clone or fetch request grants the rest of that read: for
//!   [`READ_GRANT_TTL_SECS`], every clone or fetch request of the same
//!   session to the same repository on the same server (scheme, host and
//!   port), with the same service, that would be held is let through as
//!   approved by the same approval and person ([`Pass::Granted`]). A person
//!   approves a call with one credential, so a session that holds two
//!   GitHub services (a personal account and an App, say) asks again when
//!   the same repository is read with the other one.
//!
//! A clone or fetch reads with git's upload-pack, and in a repository that
//! keeps files in Git LFS it also downloads them: a Git LFS batch that
//! provably downloads (`policy_engine::classify_lfs_batch_body`, fail
//! closed) and the lock check, which only reads. A batch that may upload is
//! never a read.
//!
//! Only a hold is ever skipped. A block, a rate limit, a session that ended
//! and a service taken out are decided before this, as for any request.

use cache::CacheStore;
use common::git::{lfs, smart_http, PackService, FLUSH_PKT, LFS_BATCH, LFS_LOCK_CHECK};
use context::ProxyContext;
use policy::MatchedRule;
use policy_engine::{classify_lfs_batch_body, LfsOpKind, PreviewDecision};
use serde::{Deserialize, Serialize};

/// How long an approved clone or fetch covers its repository.
pub const READ_GRANT_TTL_SECS: u64 = 10 * 60;

/// The longest repository path a grant is kept for. Longer ones are held
/// as before.
const MAX_GRANT_REPO_LEN: usize = 512;

/// The approval a clone or fetch was let through with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadGrant {
    pub approval_id: String,
    pub triggered_at: String,
    pub approved_by: Option<String>,
}

/// Why a request a rule would hold goes without one.
#[derive(Debug, Clone)]
pub enum Pass {
    /// A push's ref discovery, which a clone's discovery of the same
    /// repository would read without asking. `rule` is the rule that lets
    /// that read through.
    RefDiscovery { rule: Option<MatchedRule> },
    /// git's probe before a large push, which changes nothing.
    PushProbe,
    /// A clone or fetch request, or a push's ref discovery, of a repository
    /// whose clone or fetch was just approved.
    Granted(ReadGrant),
}

/// Whether a git request that a rule would hold goes without a hold (see
/// the module's notes). `preview` is what the rules decide for a request
/// to the same host, by path: the read a push's discovery stands for.
/// `body` is the request's whole body, when the gateway read it whole.
/// `origin` is the server the request goes to, as
/// `crate::git_answer::remote_url` gives it (`https://github.com/`).
/// `service` is the credential it goes out with, as [`service_of`] names it.
#[allow(clippy::too_many_arguments)]
pub async fn pass(
    cache: &dyn CacheStore,
    ctx: &ProxyContext,
    origin: &str,
    service: &str,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    preview: impl FnOnce(&str) -> (PreviewDecision, Option<MatchedRule>),
) -> Option<Pass> {
    let repo = match smart_http(method, path) {
        Some(git) if git.service == PackService::ReceivePack => {
            if !git.discovery {
                return (body == Some(PUSH_PROBE)).then_some(Pass::PushProbe);
            }
            let base = path.split_once('?').map_or(path, |(base, _)| base);
            let read = format!("{base}?service={}", PackService::UploadPack.name());
            if let (PreviewDecision::Allow, rule) = preview(&read) {
                return Some(Pass::RefDiscovery { rule });
            }
            git.repo
        }
        _ => read_repo(method, path, body)?,
    };
    let key = grant_key(ctx, origin, service, repo)?;
    cache.get::<ReadGrant>(&key).await.map(Pass::Granted)
}

/// Remember that `grant` approved a clone or fetch request, so the rest of
/// that read goes without another approval. Anything else is not kept.
/// `origin`, `service` and `body` are as for [`pass`].
#[allow(clippy::too_many_arguments)]
pub async fn grant_read(
    cache: &dyn CacheStore,
    ctx: &ProxyContext,
    origin: &str,
    service: &str,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    grant: &ReadGrant,
) {
    if let Some(key) =
        read_repo(method, path, body).and_then(|repo| grant_key(ctx, origin, service, repo))
    {
        cache.set(&key, grant, READ_GRANT_TTL_SECS).await;
    }
}

/// The credential a git request goes out with, as a grant names it: the
/// app connection the rules chose for it and the keys it carries (in one
/// order), the two things a rule matches a service on. Two GitHub services
/// of one session never share a grant, so approving a clone with one never
/// lets the other read.
pub fn service_of(winning_connection_id: Option<&str>, injected_secret_ids: &[String]) -> String {
    let mut keys: Vec<&str> = injected_secret_ids.iter().map(String::as_str).collect();
    keys.sort_unstable();
    keys.dedup();
    format!(
        "connection={}/keys={}",
        winning_connection_id.unwrap_or(""),
        keys.join(","),
    )
}

/// The body of git's push probe: an empty command list.
const PUSH_PROBE: &[u8] = FLUSH_PKT;

/// Whether this request's body tells if it goes without a hold: a Git LFS
/// batch, which downloads or uploads, and what may be git's push probe,
/// whose length says so. The gateway reads such a body whole.
pub fn reads_body(method: &str, path: &str, content_length: Option<u64>) -> bool {
    if !method.eq_ignore_ascii_case("POST") {
        return false;
    }
    if lfs(path).is_some_and(|l| l.endpoint == LFS_BATCH) {
        return true;
    }
    content_length == u64::try_from(PUSH_PROBE.len()).ok()
        && smart_http(method, path).is_some_and(|g| g.service == PackService::ReceivePack)
}

/// The repository a clone or fetch request reads, if the request is one
/// (see the module's notes). An LFS request with a query, a batch whose
/// body the gateway did not read whole, and every other request read
/// nothing.
fn read_repo<'a>(method: &str, path: &'a str, body: Option<&[u8]>) -> Option<&'a str> {
    if let Some(git) = smart_http(method, path) {
        return (git.service == PackService::UploadPack).then_some(git.repo);
    }
    if !method.eq_ignore_ascii_case("POST") || path.contains('?') {
        return None;
    }
    let lfs = lfs(path)?;
    let reads = match lfs.endpoint {
        LFS_BATCH => classify_lfs_batch_body(body) == LfsOpKind::Download,
        LFS_LOCK_CHECK => true,
        _ => false,
    };
    reads.then_some(lfs.repo)
}

/// The grant's key: one session's reads of one repository on one server,
/// with one service ([`service_of`]). The server is its scheme, host and
/// port, so two servers on one host never share a grant, and it compares
/// without case. The repository keeps its case: a server may hold `App`
/// and `app` as two repositories, so one spelling's approval never reads
/// the other. It has no `.git` (`common::git`): hosts serve `app` and
/// `app.git` as one repository, and git-lfs adds `.git` to a remote that
/// has none.
fn grant_key(ctx: &ProxyContext, origin: &str, service: &str, repo: &str) -> Option<String> {
    let (Some(org), Some(vault), Some(session)) = (
        ctx.organization_id.as_deref(),
        ctx.workspace_id.as_deref(),
        ctx.session_id.as_deref(),
    ) else {
        return None;
    };
    if repo.is_empty() || repo.len() > MAX_GRANT_REPO_LEN {
        return None;
    }
    Some(format!(
        "git_read_grant:{org}:{vault}:{session}:{service}:{}:{repo}",
        origin.to_ascii_lowercase(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: &str = "https://github.com/";
    /// The service a test's requests go out with.
    const SVC: &str = "connection=gh-personal/keys=";
    const CLONE_REFS: &str = "/acme/app.git/info/refs?service=git-upload-pack";
    const CLONE_PACK: &str = "/acme/app.git/git-upload-pack";
    const PUSH_REFS: &str = "/acme/app.git/info/refs?service=git-receive-pack";
    const PUSH_PACK: &str = "/acme/app.git/git-receive-pack";

    fn ctx(session: &str) -> ProxyContext {
        ProxyContext {
            workspace_id: Some("v1".into()),
            organization_id: Some("o1".into()),
            session_id: Some(session.into()),
            session_name: None,
            session_token: String::new(),
            unclaimed_until_ms: None,
        }
    }

    fn grant() -> ReadGrant {
        ReadGrant {
            approval_id: "ap-1".into(),
            triggered_at: "2026-12-15T00:00:00Z".into(),
            approved_by: Some("dana@example.com".into()),
        }
    }

    fn held(_: &str) -> (PreviewDecision, Option<MatchedRule>) {
        (
            PreviewDecision::NeedsApproval {
                rule_id: "r".into(),
            },
            None,
        )
    }

    fn allowed(read: &str) -> (PreviewDecision, Option<MatchedRule>) {
        assert_eq!(read, "/acme/app.git/info/refs?service=git-upload-pack");
        (PreviewDecision::Allow, None)
    }

    /// What a pass says, as text a test compares.
    fn said(pass: Option<Pass>) -> Option<String> {
        pass.map(|p| match p {
            Pass::RefDiscovery { rule } => format!("discovery {}", rule.is_some()),
            Pass::PushProbe => "probe".to_string(),
            Pass::Granted(g) => format!("granted {}", g.approval_id),
        })
    }

    async fn ask(
        cache: &dyn CacheStore,
        ctx: &ProxyContext,
        host: &str,
        method: &str,
        path: &str,
        preview: fn(&str) -> (PreviewDecision, Option<MatchedRule>),
    ) -> Option<String> {
        said(pass(cache, ctx, host, SVC, method, path, None, preview).await)
    }

    const LFS_BATCH_PATH: &str = "/acme/app.git/info/lfs/objects/batch";
    const DOWNLOAD: &[u8] = br#"{"operation":"download","objects":[{"oid":"a","size":1}]}"#;
    const UPLOAD: &[u8] = br#"{"operation":"upload","objects":[{"oid":"a","size":1}]}"#;

    async fn ask_lfs(cache: &dyn CacheStore, path: &str, body: Option<&[u8]>) -> Option<String> {
        said(pass(cache, &ctx("s1"), HOST, SVC, "POST", path, body, held).await)
    }

    #[tokio::test]
    async fn a_push_discovery_goes_when_its_read_would() {
        let cache = cache::in_memory();
        let me = ctx("s1");
        assert_eq!(
            ask(&*cache, &me, HOST, "GET", PUSH_REFS, allowed)
                .await
                .as_deref(),
            Some("discovery false")
        );
        assert_eq!(ask(&*cache, &me, HOST, "GET", PUSH_REFS, held).await, None);
        // The push itself is always held.
        assert_eq!(
            ask(&*cache, &me, HOST, "POST", PUSH_PACK, allowed).await,
            None
        );
    }

    #[tokio::test]
    async fn an_approved_clone_covers_the_rest_of_it_and_the_push_discovery() {
        let cache = cache::in_memory();
        let me = ctx("s1");
        assert_eq!(
            ask(&*cache, &me, HOST, "POST", CLONE_PACK, held).await,
            None
        );
        grant_read(&*cache, &me, HOST, SVC, "GET", CLONE_REFS, None, &grant()).await;
        for (method, path) in [
            ("POST", CLONE_PACK),
            ("GET", CLONE_REFS),
            ("GET", PUSH_REFS),
        ] {
            assert_eq!(
                ask(&*cache, &me, HOST, method, path, held).await.as_deref(),
                Some("granted ap-1"),
                "{method} {path}"
            );
        }
        // The same host spelt another way.
        assert_eq!(
            ask(
                &*cache,
                &me,
                "https://GitHub.com/",
                "POST",
                CLONE_PACK,
                held
            )
            .await
            .as_deref(),
            Some("granted ap-1")
        );
        // Never the push.
        assert_eq!(ask(&*cache, &me, HOST, "POST", PUSH_PACK, held).await, None);
    }

    #[tokio::test]
    async fn a_grant_is_for_one_session_one_server_and_one_repository() {
        let cache = cache::in_memory();
        grant_read(
            &*cache,
            &ctx("s1"),
            HOST,
            SVC,
            "GET",
            CLONE_REFS,
            None,
            &grant(),
        )
        .await;
        let other_repo = "/acme/other.git/git-upload-pack";
        assert_eq!(
            ask(&*cache, &ctx("s2"), HOST, "POST", CLONE_PACK, held).await,
            None
        );
        for other_server in [
            "https://gitlab.com/",
            "https://github.com:8443/",
            "http://github.com/",
        ] {
            assert_eq!(
                ask(&*cache, &ctx("s1"), other_server, "POST", CLONE_PACK, held).await,
                None,
                "{other_server}"
            );
        }
        assert_eq!(
            ask(&*cache, &ctx("s1"), HOST, "POST", other_repo, held).await,
            None
        );
        // A server may hold `App` and `app` as two repositories.
        assert_eq!(
            ask(
                &*cache,
                &ctx("s1"),
                HOST,
                "POST",
                "/acme/App.git/git-upload-pack",
                held
            )
            .await,
            None
        );
    }

    /// A session that holds two GitHub services: approving a clone with one
    /// never lets the same repository be read with the other. Each asks
    /// for its own approval, and the first one's grant still covers it.
    #[tokio::test]
    async fn a_grant_is_for_the_service_it_was_approved_with() {
        let cache = cache::in_memory();
        let me = ctx("s1");
        let app = service_of(Some("gh-app"), &[]);
        grant_read(&*cache, &me, HOST, SVC, "GET", CLONE_REFS, None, &grant()).await;
        let read_with = |service: String| {
            let cache = &*cache;
            let me = &me;
            async move { said(pass(cache, me, HOST, &service, "POST", CLONE_PACK, None, held).await) }
        };
        assert_eq!(read_with(app.clone()).await, None);
        assert_eq!(
            read_with(service_of(None, &["key-1".to_string()])).await,
            None
        );
        assert_eq!(read_with(service_of(None, &[])).await, None);
        assert_eq!(
            read_with(SVC.to_string()).await.as_deref(),
            Some("granted ap-1")
        );
        // The App's own approval grants the App alone.
        let mut second = grant();
        second.approval_id = "ap-2".into();
        grant_read(&*cache, &me, HOST, &app, "GET", CLONE_REFS, None, &second).await;
        assert_eq!(read_with(app).await.as_deref(), Some("granted ap-2"));
        assert_eq!(
            read_with(SVC.to_string()).await.as_deref(),
            Some("granted ap-1")
        );
    }

    #[test]
    fn a_service_is_its_connection_and_its_keys_in_one_order() {
        assert_eq!(service_of(Some("gh-personal"), &[]), SVC);
        assert_eq!(
            service_of(None, &["k2".into(), "k1".into(), "k2".into()]),
            service_of(None, &["k1".into(), "k2".into()])
        );
        assert_ne!(service_of(None, &["k1".into()]), service_of(None, &[]));
        assert_ne!(
            service_of(Some("c1"), &["k1".into()]),
            service_of(Some("c1"), &[])
        );
        assert_ne!(
            service_of(None, &["c1".into()]),
            service_of(Some("c1"), &[])
        );
    }

    #[tokio::test]
    async fn only_a_clone_or_fetch_grants() {
        let cache = cache::in_memory();
        let me = ctx("s1");
        grant_read(&*cache, &me, HOST, SVC, "POST", PUSH_PACK, None, &grant()).await;
        grant_read(
            &*cache,
            &me,
            HOST,
            SVC,
            "GET",
            "/repos/acme/app",
            None,
            &grant(),
        )
        .await;
        assert_eq!(
            ask(&*cache, &me, HOST, "POST", CLONE_PACK, held).await,
            None
        );
    }

    #[tokio::test]
    async fn an_approved_clone_covers_its_lfs_downloads_and_lock_check() {
        let cache = cache::in_memory();
        grant_read(
            &*cache,
            &ctx("s1"),
            HOST,
            SVC,
            "GET",
            CLONE_REFS,
            None,
            &grant(),
        )
        .await;
        assert_eq!(
            ask_lfs(&*cache, LFS_BATCH_PATH, Some(DOWNLOAD))
                .await
                .as_deref(),
            Some("granted ap-1")
        );
        assert_eq!(
            ask_lfs(&*cache, "/acme/app/info/lfs/locks/verify", None)
                .await
                .as_deref(),
            Some("granted ap-1")
        );
    }

    #[tokio::test]
    async fn an_lfs_batch_that_may_upload_is_never_a_read() {
        let cache = cache::in_memory();
        grant_read(
            &*cache,
            &ctx("s1"),
            HOST,
            SVC,
            "GET",
            CLONE_REFS,
            None,
            &grant(),
        )
        .await;
        // An upload, a body the gateway did not read whole, a doubtful body,
        // and a query string all fail closed.
        for (path, body) in [
            (LFS_BATCH_PATH, Some(UPLOAD)),
            (LFS_BATCH_PATH, None),
            (
                LFS_BATCH_PATH,
                Some(br#"{"operation":"download","operation":"upload"}"#.as_slice()),
            ),
            ("/acme/app.git/info/lfs/objects/batch?x=1", Some(DOWNLOAD)),
            ("/acme/app.git/info/lfs/locks", None),
            ("/acme/app.git/info/lfs/locks/42/unlock", None),
        ] {
            assert_eq!(ask_lfs(&*cache, path, body).await, None, "{path} {body:?}");
        }
    }

    #[tokio::test]
    async fn an_approved_lfs_download_grants_the_rest_of_the_read() {
        let cache = cache::in_memory();
        let me = ctx("s1");
        grant_read(
            &*cache,
            &me,
            HOST,
            SVC,
            "POST",
            LFS_BATCH_PATH,
            Some(UPLOAD),
            &grant(),
        )
        .await;
        assert_eq!(
            ask(&*cache, &me, HOST, "POST", CLONE_PACK, held).await,
            None
        );
        grant_read(
            &*cache,
            &me,
            HOST,
            SVC,
            "POST",
            LFS_BATCH_PATH,
            Some(DOWNLOAD),
            &grant(),
        )
        .await;
        assert_eq!(
            ask(&*cache, &me, HOST, "POST", CLONE_PACK, held)
                .await
                .as_deref(),
            Some("granted ap-1")
        );
    }

    #[test]
    fn only_an_lfs_batch_and_a_push_probe_need_their_body() {
        assert!(reads_body("POST", LFS_BATCH_PATH, None));
        assert!(reads_body(
            "post",
            "/g/sub/app/info/lfs/objects/batch",
            Some(900)
        ));
        assert!(reads_body("POST", PUSH_PACK, Some(4)));
        assert!(!reads_body("POST", PUSH_PACK, Some(5)));
        assert!(!reads_body("POST", PUSH_PACK, None));
        assert!(!reads_body("POST", CLONE_PACK, Some(4)));
        assert!(!reads_body("GET", LFS_BATCH_PATH, None));
        assert!(!reads_body(
            "POST",
            "/acme/app.git/info/lfs/locks/verify",
            None
        ));
    }

    #[tokio::test]
    async fn a_push_probe_goes_and_the_push_is_held() {
        let cache = cache::in_memory();
        let me = ctx("s1");
        let probe = pass(
            &*cache,
            &me,
            HOST,
            SVC,
            "POST",
            PUSH_PACK,
            Some(b"0000"),
            held,
        )
        .await;
        assert_eq!(said(probe).as_deref(), Some("probe"));
        for body in [
            None,
            Some(b"0000PACK".as_slice()),
            Some(b"00000000".as_slice()),
        ] {
            let push = pass(&*cache, &me, HOST, SVC, "POST", PUSH_PACK, body, held).await;
            assert_eq!(said(push), None, "{body:?}");
        }
    }

    #[tokio::test]
    async fn anything_that_is_not_git_is_held_as_before() {
        let cache = cache::in_memory();
        let me = ctx("s1");
        grant_read(&*cache, &me, HOST, SVC, "GET", CLONE_REFS, None, &grant()).await;
        assert_eq!(
            ask(&*cache, &me, HOST, "GET", "/acme/app", allowed).await,
            None
        );
        let no_session = ProxyContext {
            session_id: None,
            ..ctx("s1")
        };
        assert_eq!(
            ask(&*cache, &no_session, HOST, "POST", CLONE_PACK, held).await,
            None
        );
    }
}
