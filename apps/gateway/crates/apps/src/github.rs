//! The GitHub account and repository a request addresses, read from its
//! path. The gateway uses it to tell which of a session's GitHub services a
//! request is for, so an agent with a GitHub App and a personal account
//! needs no `x-onecli-service-id` header for a repository one of them owns.

/// The provider id of a personal GitHub account (OAuth).
pub const GITHUB_PROVIDER: &str = "github";
/// The provider id of a GitHub App installation.
pub const GITHUB_APP_PROVIDER: &str = "github-app";

/// What a GitHub request addresses: the account (user or organization) and,
/// when the path names one, the repository.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GitHubTarget<'a> {
    pub owner: &'a str,
    pub repo: Option<&'a str>,
}

impl GitHubTarget<'_> {
    /// Whether `full_name` (`owner/name`, as GitHub lists an installation's
    /// repositories) is this target's repository. GitHub names compare
    /// without case.
    #[must_use]
    pub fn is_repo(&self, full_name: &str) -> bool {
        let Some(repo) = self.repo else {
            return false;
        };
        full_name.split_once('/').is_some_and(|(owner, name)| {
            owner.eq_ignore_ascii_case(self.owner) && name.eq_ignore_ascii_case(repo)
        })
    }
}

/// The account and repository of a request to a GitHub host, from its path:
///
/// - `github.com/{owner}/{repo}[.git]/…` (git, LFS, archives, releases) and
///   `raw.githubusercontent.com/{owner}/{repo}/…`;
/// - `api.github.com/repos/{owner}/{repo}/…`, `/orgs/{org}/…` and
///   `/users/{user}/…`, and `uploads.github.com/repos/{owner}/{repo}/…`
///   (release assets).
///
/// `None` for any other host or path (`/user`, `/graphql`, `/search/…`), and
/// for a name GitHub would not accept. The answer only steers which of the
/// session's own services a request uses, never whether it may be sent.
#[must_use]
pub fn github_target<'a>(hostname: &str, path: &'a str) -> Option<GitHubTarget<'a>> {
    let path = path.split(['?', '#']).next().unwrap_or_default();
    let mut segments = path.split('/').filter(|s| !s.is_empty());
    let (owner, repo) = if hostname.eq_ignore_ascii_case("api.github.com")
        || hostname.eq_ignore_ascii_case("uploads.github.com")
    {
        match segments.next()? {
            "repos" => (segments.next()?, segments.next()),
            "orgs" | "users" => (segments.next()?, None),
            _ => return None,
        }
    } else if hostname.eq_ignore_ascii_case("github.com")
        || hostname.eq_ignore_ascii_case("raw.githubusercontent.com")
    {
        (segments.next()?, segments.next())
    } else {
        return None;
    };
    if !is_login(owner) {
        return None;
    }
    let repo = repo
        .map(|r| r.strip_suffix(".git").unwrap_or(r))
        .filter(|r| is_repo_name(r));
    Some(GitHubTarget { owner, repo })
}

/// A GitHub login: letters, digits and hyphens, at most 39 characters.
fn is_login(s: &str) -> bool {
    (1..=39).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// A GitHub repository name: letters, digits, `.`, `-` and `_`, at most 100
/// characters, and not `.` or `..`.
fn is_repo_name(s: &str) -> bool {
    (1..=100).contains(&s.len())
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target<'a>(host: &str, path: &'a str) -> Option<(&'a str, Option<&'a str>)> {
        github_target(host, path).map(|t| (t.owner, t.repo))
    }

    #[test]
    fn git_and_lfs_paths_name_the_repository() {
        for path in [
            "/acme/app.git/info/refs?service=git-upload-pack",
            "/acme/app.git/git-receive-pack",
            "/acme/app/git-upload-pack",
            "/acme/app.git/info/lfs/objects/batch",
            "/acme/app/archive/refs/heads/main.zip",
        ] {
            assert_eq!(
                target("github.com", path),
                Some(("acme", Some("app"))),
                "{path}"
            );
        }
        assert_eq!(
            target("raw.githubusercontent.com", "/acme/app/main/README.md"),
            Some(("acme", Some("app")))
        );
        assert_eq!(
            target("GitHub.com", "/Acme/App.git/info/refs"),
            Some(("Acme", Some("App")))
        );
    }

    #[test]
    fn api_paths_name_the_account_and_repository() {
        assert_eq!(
            target("api.github.com", "/repos/acme/app/pulls?state=open"),
            Some(("acme", Some("app")))
        );
        assert_eq!(
            target("api.github.com", "/orgs/acme/repos"),
            Some(("acme", None))
        );
        assert_eq!(
            target("api.github.com", "/users/octo/repos"),
            Some(("octo", None))
        );
        assert_eq!(
            target("api.github.com", "/repos/acme"),
            Some(("acme", None))
        );
        assert_eq!(
            target(
                "uploads.github.com",
                "/repos/acme/app/releases/7/assets?name=a.zip"
            ),
            Some(("acme", Some("app")))
        );
    }

    #[test]
    fn paths_of_no_account_name_none() {
        for path in [
            "/user",
            "/user/repos",
            "/graphql",
            "/search/code?q=x",
            "/",
            "",
        ] {
            assert_eq!(target("api.github.com", path), None, "{path}");
        }
        assert_eq!(target("github.com", "/"), None);
        assert_eq!(target("gitlab.com", "/acme/app.git/info/refs"), None);
        assert_eq!(target("api.github.com.evil.test", "/repos/acme/app"), None);
    }

    #[test]
    fn a_name_github_would_refuse_names_nothing() {
        assert_eq!(target("github.com", "/ac%20me/app.git"), None);
        assert_eq!(target("api.github.com", "/repos/a_b/app"), None);
        assert_eq!(
            target("github.com", &format!("/{}/app", "a".repeat(40))),
            None
        );
        assert_eq!(target("github.com", "/acme/.."), Some(("acme", None)));
        assert_eq!(target("github.com", "/acme/a%2Fb"), Some(("acme", None)));
    }

    #[test]
    fn a_full_name_matches_without_case() {
        let t = github_target("github.com", "/Acme/App.git/info/refs").unwrap();
        assert!(t.is_repo("acme/app"));
        assert!(t.is_repo("ACME/APP"));
        assert!(!t.is_repo("acme/other"));
        assert!(!t.is_repo("other/app"));
        assert!(!t.is_repo("acme"));
        let owner_only = github_target("api.github.com", "/orgs/acme").unwrap();
        assert!(!owner_only.is_repo("acme/app"));
    }
}
