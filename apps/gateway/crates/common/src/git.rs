//! Git's smart-HTTP protocol, as a request shows it. A clone, fetch or push
//! over https is two requests to one repository: a `GET …/info/refs?service=`
//! discovery, then a `POST` to the pack service it named.
//!
//! Git LFS lives under the same repository path (`…/info/lfs/`): a batch
//! request that downloads or uploads files, and file locks.

/// The pack service a git request is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackService {
    /// `git-upload-pack`: the server uploads, so a clone or a fetch.
    UploadPack,
    /// `git-receive-pack`: the server receives, so a push.
    ReceivePack,
}

impl PackService {
    /// The service's name on the wire.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::UploadPack => "git-upload-pack",
            Self::ReceivePack => "git-receive-pack",
        }
    }

    fn from_name(name: &str) -> Option<Self> {
        match name {
            "git-upload-pack" => Some(Self::UploadPack),
            "git-receive-pack" => Some(Self::ReceivePack),
            _ => None,
        }
    }
}

/// One request of git's smart-HTTP protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SmartHttp<'a> {
    /// The repository's path, without slashes around it or its `.git`:
    /// `owner/repo` on GitHub, `group/sub/repo` on GitLab.
    pub repo: &'a str,
    pub service: PackService,
    /// The `GET …/info/refs?service=` discovery, not the pack `POST`.
    pub discovery: bool,
}

/// The smart-HTTP request `method path` is, if it is one. `path` may carry
/// its query.
///
/// A discovery names its service once. Git never sends a query that names
/// it twice, and a server could read either one, so such a request is none
/// here: no approval lets it through and no card names it.
#[must_use]
pub fn smart_http<'a>(method: &str, path: &'a str) -> Option<SmartHttp<'a>> {
    let (base, query) = path.split_once('?').unwrap_or((path, ""));
    let (repo, service, discovery) = if method.eq_ignore_ascii_case("GET") {
        let repo = base.strip_suffix("/info/refs")?;
        let mut named = query.split('&').filter_map(|p| p.strip_prefix("service="));
        let service = PackService::from_name(named.next()?)?;
        if named.next().is_some() {
            return None;
        }
        (repo, service, true)
    } else if method.eq_ignore_ascii_case("POST") {
        let (repo, name) = base.rsplit_once('/')?;
        (repo, PackService::from_name(name)?, false)
    } else {
        return None;
    };
    Some(SmartHttp {
        repo: repo_name(repo),
        service,
        discovery,
    })
}

/// Where Git LFS lives under a repository's path.
const LFS: &str = "/info/lfs/";

/// The Git LFS batch endpoint, under [`LFS`].
pub const LFS_BATCH: &str = "objects/batch";

/// The Git LFS lock check a push makes first, under [`LFS`]. It only reads.
pub const LFS_LOCK_CHECK: &str = "locks/verify";

/// One Git LFS request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Lfs<'a> {
    /// The repository's path, as [`SmartHttp::repo`] has it.
    pub repo: &'a str,
    /// What follows `info/lfs/`: [`LFS_BATCH`], `locks`, [`LFS_LOCK_CHECK`],
    /// `locks/<id>/unlock`.
    pub endpoint: &'a str,
}

/// The Git LFS request `path` is, if it is one. `path` may carry its query.
/// The endpoint follows the last `/info/lfs/`: no endpoint holds one, but a
/// repository's path may (an owner `info` with a repository `lfs`). Read
/// after the first, such a batch would not be one, and the check that tells
/// an upload from a download would not run.
#[must_use]
pub fn lfs(path: &str) -> Option<Lfs<'_>> {
    let base = path.split_once('?').map_or(path, |(base, _)| base);
    let (repo, endpoint) = base.rsplit_once(LFS)?;
    Some(Lfs {
        repo: repo_name(repo),
        endpoint,
    })
}

/// A repository's path without slashes around it or its `.git`.
fn repo_name(raw: &str) -> &str {
    let repo = raw.trim_matches('/');
    repo.strip_suffix(".git").unwrap_or(repo)
}

/// One command of a push: `<old-oid> <new-oid> <ref>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PushCommand<'a> {
    pub old: &'a str,
    pub new: &'a str,
    pub name: &'a str,
}

impl PushCommand<'_> {
    /// The push creates the ref (it had none).
    #[must_use]
    pub fn creates(&self) -> bool {
        is_zero_oid(self.old)
    }

    /// The push deletes the ref.
    #[must_use]
    pub fn deletes(&self) -> bool {
        is_zero_oid(self.new)
    }
}

/// What a push's request body begins with: its commands, and the
/// capabilities the first one names.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PushCommands<'a> {
    pub commands: Vec<PushCommand<'a>>,
    capabilities: &'a str,
}

impl PushCommands<'_> {
    /// Whether the push asked for capability `name`.
    #[must_use]
    pub fn asks_for(&self, name: &str) -> bool {
        self.capabilities.split(' ').any(|c| c == name)
    }
}

/// Read the commands a push's request body (`git-receive-pack`) begins
/// with: pkt-lines of `<old-oid> <new-oid> <ref>`, the first followed by a
/// NUL and the capabilities, after any `shallow <oid>` lines and ending at a
/// flush (`0000`) before the PACK. Stops at anything malformed, and at the
/// end of `body` when it is only the start of the request: never a guess.
#[must_use]
pub fn push_commands(body: &[u8]) -> PushCommands<'_> {
    let mut out = PushCommands::default();
    let mut rest = body;
    while rest.len() >= 4 {
        // A pkt-line length is exactly four hex digits (`from_str_radix`
        // alone would also take a sign).
        let Some(len) = std::str::from_utf8(&rest[..4])
            .ok()
            .filter(|h| h.bytes().all(|b| b.is_ascii_hexdigit()))
            .and_then(|h| usize::from_str_radix(h, 16).ok())
        else {
            break;
        };
        if len < 4 || len > rest.len() {
            break; // flush (end of commands) or cut short
        }
        let line = &rest[4..len];
        rest = &rest[len..];
        let (command, capabilities) = match line.iter().position(|&b| b == 0) {
            Some(nul) => (
                &line[..nul],
                std::str::from_utf8(&line[nul + 1..]).unwrap_or_default(),
            ),
            None => (line, ""),
        };
        let Ok(command) = std::str::from_utf8(command) else {
            break;
        };
        let command = command.trim_end();
        if command.strip_prefix("shallow ").is_some_and(is_oid) {
            continue;
        }
        let mut fields = command.splitn(3, ' ');
        let (Some(old), Some(new), Some(name)) = (fields.next(), fields.next(), fields.next())
        else {
            break;
        };
        if !is_oid(old) || !is_oid(new) {
            break;
        }
        if out.commands.is_empty() {
            out.capabilities = capabilities.trim();
        }
        out.commands.push(PushCommand { old, new, name });
    }
    out
}

/// An object id as git writes it: SHA-1 (40) or SHA-256 (64) hex digits.
fn is_oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The all-zero id a command uses for "no ref" (create from, delete to).
fn is_zero_oid(s: &str) -> bool {
    s.bytes().all(|b| b == b'0')
}

/// The flush pkt-line, which ends a list.
pub const FLUSH_PKT: &[u8] = b"0000";

/// The most a pkt-line carries after its four-digit length.
pub const MAX_PKT_PAYLOAD: usize = 65516;

/// `payload` as a pkt-line, appended to `out`. A payload over
/// [`MAX_PKT_PAYLOAD`] is cut to it.
pub fn put_pkt_line(out: &mut Vec<u8>, payload: &[u8]) {
    let payload = &payload[..payload.len().min(MAX_PKT_PAYLOAD)];
    out.extend_from_slice(format!("{:04x}", payload.len() + 4).as_bytes());
    out.extend_from_slice(payload);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_discovery_names_its_service_and_repository() {
        let clone = smart_http("GET", "/acme/app.git/info/refs?service=git-upload-pack");
        assert_eq!(
            clone,
            Some(SmartHttp {
                repo: "acme/app",
                service: PackService::UploadPack,
                discovery: true,
            })
        );
        let push = smart_http(
            "get",
            "/group/sub/app/info/refs?x=1&service=git-receive-pack",
        );
        assert_eq!(
            push,
            Some(SmartHttp {
                repo: "group/sub/app",
                service: PackService::ReceivePack,
                discovery: true,
            })
        );
    }

    #[test]
    fn the_pack_post_names_its_service_and_repository() {
        assert_eq!(
            smart_http("POST", "/acme/app.git/git-receive-pack"),
            Some(SmartHttp {
                repo: "acme/app",
                service: PackService::ReceivePack,
                discovery: false,
            })
        );
        assert_eq!(
            smart_http("POST", "/acme/app/git-upload-pack"),
            Some(SmartHttp {
                repo: "acme/app",
                service: PackService::UploadPack,
                discovery: false,
            })
        );
    }

    #[test]
    fn anything_else_is_not_smart_http() {
        for (method, path) in [
            ("GET", "/acme/app.git/info/refs"),
            ("GET", "/acme/app.git/info/refs?service=git-upload-archive"),
            // A service named twice, whatever the values.
            (
                "GET",
                "/acme/app.git/info/refs?service=git-upload-pack&service=git-receive-pack",
            ),
            (
                "GET",
                "/acme/app.git/info/refs?service=unknown&service=git-receive-pack",
            ),
            (
                "GET",
                "/acme/app.git/info/refs?service=git-upload-pack&service=git-upload-pack",
            ),
            ("POST", "/acme/app.git/info/refs?service=git-upload-pack"),
            ("GET", "/acme/app.git/git-upload-pack"),
            ("PUT", "/acme/app.git/git-receive-pack"),
            ("POST", "/acme/app.git/info/lfs/objects/batch"),
            ("GET", "/repos/acme/app"),
        ] {
            assert_eq!(smart_http(method, path), None, "{method} {path}");
        }
    }

    #[test]
    fn an_lfs_request_names_its_repository_and_endpoint() {
        assert_eq!(
            lfs("/acme/app.git/info/lfs/objects/batch"),
            Some(Lfs {
                repo: "acme/app",
                endpoint: LFS_BATCH,
            })
        );
        assert_eq!(
            lfs("/group/sub/app/info/lfs/locks/verify?x=1"),
            Some(Lfs {
                repo: "group/sub/app",
                endpoint: LFS_LOCK_CHECK,
            })
        );
        assert_eq!(lfs("/acme/app.git/git-upload-pack"), None);
        assert_eq!(lfs("/acme/app.git/info/refs?service=git-upload-pack"), None);
    }

    #[test]
    fn a_repository_path_that_holds_info_lfs_is_still_its_repository() {
        assert_eq!(
            lfs("/info/lfs/info/lfs/objects/batch"),
            Some(Lfs {
                repo: "info/lfs",
                endpoint: LFS_BATCH,
            })
        );
        assert_eq!(
            lfs("/group/info/lfs/app/info/lfs/locks/7/unlock"),
            Some(Lfs {
                repo: "group/info/lfs/app",
                endpoint: "locks/7/unlock",
            })
        );
    }

    fn pkt(line: &str) -> Vec<u8> {
        let mut out = Vec::new();
        put_pkt_line(&mut out, line.as_bytes());
        out
    }

    #[test]
    fn a_push_names_its_commands_and_the_first_ones_capabilities() {
        let (zero, a, b) = ("0".repeat(40), "a".repeat(40), "b".repeat(40));
        let mut body = pkt(&format!("shallow {b}"));
        body.extend(pkt(&format!(
            "{zero} {a} refs/heads/new\0 report-status side-band-64k"
        )));
        body.extend(pkt(&format!("{a} {zero} refs/tags/old\n")));
        body.extend_from_slice(b"0000PACK");
        let push = push_commands(&body);
        let names: Vec<&str> = push.commands.iter().map(|c| c.name).collect();
        assert_eq!(names, ["refs/heads/new", "refs/tags/old"]);
        assert!(push.commands[0].creates() && !push.commands[0].deletes());
        assert!(push.commands[1].deletes());
        assert!(push.asks_for("side-band-64k") && push.asks_for("report-status"));
        assert!(!push.asks_for("side-band"));
    }

    #[test]
    fn a_push_cut_short_or_malformed_names_only_what_it_proves() {
        let (zero, a) = ("0".repeat(40), "a".repeat(40));
        let whole = pkt(&format!("{zero} {a} refs/heads/x\0caps"));
        assert_eq!(push_commands(&whole[..whole.len() - 1]).commands, []);
        assert_eq!(push_commands(b"0000").commands, []);
        assert_eq!(push_commands(b"+0040").commands, []);
        let bad = pkt(&format!("{zero} nothex refs/heads/x"));
        assert_eq!(push_commands(&bad).commands, []);
    }

    #[test]
    fn a_pkt_line_says_its_length_and_never_exceeds_the_protocol() {
        assert_eq!(pkt("ERR x"), b"0009ERR x");
        let mut out = Vec::new();
        put_pkt_line(&mut out, &vec![b'x'; MAX_PKT_PAYLOAD + 10]);
        assert_eq!(&out[..4], b"fff0");
        assert_eq!(out.len(), MAX_PKT_PAYLOAD + 4);
    }
}
