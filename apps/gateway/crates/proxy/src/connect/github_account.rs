//! Which of a session's GitHub services serves a request, by the account
//! the request addresses.
//!
//! A session may hold more than one GitHub service: a GitHub App installed
//! on an organization and a person's own account, say. Every one of them
//! serves `github.com`, so without this every git and gh call would need an
//! `x-onecli-service-id` header. The request's path names the account
//! (`github.com/acme/app.git`, `api.github.com/repos/acme/app`), and that
//! is enough to choose in the common cases:
//!
//! 1. A GitHub App installed on that account, when it reaches the
//!    repository (an installation on all repositories, or the repository is
//!    in its list).
//! 2. Otherwise a personal account: the one whose login is the owner, else
//!    the only one. A path with no account (`/user`, `/graphql`) goes to the
//!    only personal account too.
//! 3. Otherwise the only App installed on that account, whatever its list
//!    says: the list is read when the App is connected and may be stale.
//!
//! Anything else stays ambiguous and the request is answered with the
//! choices, as before. A pin (`x-onecli-service-id`) is read before any of
//! this and always wins. The choice is only ever among the session's own
//! services, so it changes which credential a request carries, never
//! whether one may be sent.

use std::borrow::Cow;

use apps::{GitHubTarget, GITHUB_APP_PROVIDER, GITHUB_PROVIDER};

/// The connections with every GitHub service but the chosen one taken out.
/// Connections of other providers are kept as they are. Unchanged when
/// fewer than two GitHub services serve the request, or none is chosen.
pub(super) fn narrow_connections_by_account<'a>(
    connections: Cow<'a, [db::AppConnectionRow]>,
    hostname: &str,
    request_path: Option<&str>,
) -> Cow<'a, [db::AppConnectionRow]> {
    let Some(path) = request_path else {
        return connections;
    };
    let serves = |c: &db::AppConnectionRow| {
        is_github(c) && apps::provider_matches_host_and_path(&c.provider, hostname, path)
    };
    let github: Vec<&db::AppConnectionRow> = connections.iter().filter(|c| serves(c)).collect();
    if github.len() < 2 {
        return connections;
    }
    let Some(chosen) = choose(&github, apps::github_target(hostname, path)) else {
        return connections;
    };
    let chosen = chosen.id.clone();
    Cow::Owned(
        connections
            .iter()
            .filter(|c| !serves(c) || c.id == chosen)
            .cloned()
            .collect(),
    )
}

fn is_github(c: &db::AppConnectionRow) -> bool {
    c.provider == GITHUB_PROVIDER || c.provider == GITHUB_APP_PROVIDER
}

/// The one connection of `github` the request is for, by the rules in the
/// module's notes. `None` when they do not settle on exactly one.
fn choose<'c>(
    github: &[&'c db::AppConnectionRow],
    target: Option<GitHubTarget<'_>>,
) -> Option<&'c db::AppConnectionRow> {
    let personal = || {
        github
            .iter()
            .copied()
            .filter(|c| c.provider == GITHUB_PROVIDER)
    };
    let Some(target) = target else {
        return only(personal());
    };
    let is_owner = |c: &db::AppConnectionRow| {
        account(c).is_some_and(|login| login.eq_ignore_ascii_case(target.owner))
    };
    let owner_apps = || {
        github
            .iter()
            .copied()
            .filter(|c| c.provider == GITHUB_APP_PROVIDER && is_owner(c))
    };
    if owner_apps().any(|c| reaches(c, &target)) {
        return only(owner_apps().filter(|c| reaches(c, &target)));
    }
    if personal().any(is_owner) {
        return only(personal().filter(|c| is_owner(c)));
    }
    if personal().next().is_some() {
        return only(personal());
    }
    only(owner_apps())
}

/// The single item, or `None` for none or more than one.
fn only<'c>(
    mut items: impl Iterator<Item = &'c db::AppConnectionRow>,
) -> Option<&'c db::AppConnectionRow> {
    let first = items.next()?;
    items.next().is_none().then_some(first)
}

/// The GitHub login a connection is of (`metadata.username`): the person
/// for an account, the user or organization an App is installed on.
fn account(c: &db::AppConnectionRow) -> Option<&str> {
    c.metadata.as_ref()?.get("username")?.as_str()
}

/// Whether an App installed on the target's account reaches its
/// repository: an installation on all of the account's repositories, a
/// path with no repository, or a repository in the App's list.
fn reaches(c: &db::AppConnectionRow, target: &GitHubTarget<'_>) -> bool {
    let Some(metadata) = c.metadata.as_ref() else {
        return false;
    };
    target.repo.is_none()
        || metadata.get("repositorySelection").and_then(|v| v.as_str()) == Some("all")
        || metadata
            .get("repos")
            .and_then(|v| v.as_array())
            .is_some_and(|repos| {
                repos
                    .iter()
                    .filter_map(|r| r.as_str())
                    .any(|r| target.is_repo(r))
            })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn conn(id: &str, provider: &str, metadata: serde_json::Value) -> db::AppConnectionRow {
        db::AppConnectionRow {
            id: id.into(),
            provider: provider.into(),
            scope: "workspace".into(),
            owner_org_id: "org_1".into(),
            metadata: Some(metadata),
            ..Default::default()
        }
    }

    fn personal(id: &str, login: &str) -> db::AppConnectionRow {
        conn(id, GITHUB_PROVIDER, json!({ "username": login }))
    }

    fn app_on_all(id: &str, account: &str) -> db::AppConnectionRow {
        conn(
            id,
            GITHUB_APP_PROVIDER,
            json!({ "username": account, "repositorySelection": "all", "repos": [] }),
        )
    }

    fn app_on(id: &str, account: &str, repos: &[&str]) -> db::AppConnectionRow {
        conn(
            id,
            GITHUB_APP_PROVIDER,
            json!({ "username": account, "repositorySelection": "selected", "repos": repos }),
        )
    }

    fn narrowed<'a>(conns: &'a [db::AppConnectionRow], host: &str, path: &str) -> Vec<&'a str> {
        let ids: Vec<String> =
            narrow_connections_by_account(Cow::Borrowed(conns), host, Some(path))
                .iter()
                .map(|c| c.id.clone())
                .collect();
        conns
            .iter()
            .map(|c| c.id.as_str())
            .filter(|id| ids.iter().any(|i| i == id))
            .collect()
    }

    const CLONE: &str = "/acme/app.git/info/refs?service=git-upload-pack";

    #[test]
    fn an_app_on_the_owner_serves_its_repository() {
        let conns = [personal("me", "octo"), app_on_all("acme-app", "acme")];
        assert_eq!(narrowed(&conns, "github.com", CLONE), ["acme-app"]);
        assert_eq!(
            narrowed(&conns, "api.github.com", "/repos/ACME/app/pulls"),
            ["acme-app"]
        );
        assert_eq!(
            narrowed(&conns, "api.github.com", "/orgs/acme/repos"),
            ["acme-app"]
        );
    }

    #[test]
    fn a_repository_of_another_account_goes_to_the_personal_account() {
        let conns = [personal("me", "octo"), app_on_all("acme-app", "acme")];
        assert_eq!(
            narrowed(&conns, "github.com", "/octo/dots.git/info/refs"),
            ["me"]
        );
        assert_eq!(
            narrowed(&conns, "github.com", "/torvalds/linux.git/info/refs"),
            ["me"]
        );
    }

    #[test]
    fn a_path_of_no_account_goes_to_the_only_personal_account() {
        let conns = [personal("me", "octo"), app_on_all("acme-app", "acme")];
        assert_eq!(narrowed(&conns, "api.github.com", "/graphql"), ["me"]);
        assert_eq!(narrowed(&conns, "api.github.com", "/user"), ["me"]);
    }

    #[test]
    fn an_app_that_does_not_list_the_repository_yields_to_a_personal_account() {
        let conns = [
            personal("me", "octo"),
            app_on("acme-app", "acme", &["acme/other"]),
        ];
        assert_eq!(narrowed(&conns, "github.com", CLONE), ["me"]);
        let listed = [
            personal("me", "octo"),
            app_on("acme-app", "acme", &["Acme/App"]),
        ];
        assert_eq!(narrowed(&listed, "github.com", CLONE), ["acme-app"]);
    }

    #[test]
    fn with_no_personal_account_the_owners_app_serves_even_off_its_list() {
        let conns = [
            app_on("acme-app", "acme", &["acme/other"]),
            app_on_all("beta-app", "beta"),
        ];
        assert_eq!(narrowed(&conns, "github.com", CLONE), ["acme-app"]);
    }

    #[test]
    fn two_personal_accounts_are_told_apart_by_owner_only() {
        let conns = [personal("me", "octo"), personal("work", "octo-work")];
        assert_eq!(
            narrowed(&conns, "github.com", "/octo-work/x.git/info/refs"),
            ["work"]
        );
        assert_eq!(
            narrowed(&conns, "github.com", "/acme/app.git/info/refs"),
            ["me", "work"]
        );
        assert_eq!(
            narrowed(&conns, "api.github.com", "/graphql"),
            ["me", "work"]
        );
    }

    #[test]
    fn two_apps_on_one_account_stay_ambiguous() {
        let conns = [
            app_on_all("a1", "acme"),
            app_on_all("a2", "acme"),
            personal("me", "octo"),
        ];
        assert_eq!(narrowed(&conns, "github.com", CLONE), ["a1", "a2", "me"]);
    }

    #[test]
    fn other_providers_are_kept_and_other_hosts_untouched() {
        let conns = [
            personal("me", "octo"),
            app_on_all("acme-app", "acme"),
            conn("slack", "slack", json!({})),
        ];
        assert_eq!(narrowed(&conns, "github.com", CLONE), ["acme-app", "slack"]);
        assert_eq!(
            narrowed(&conns, "slack.com", "/api/chat.postMessage"),
            ["me", "acme-app", "slack"]
        );
    }

    #[test]
    fn a_single_github_service_and_no_path_change_nothing() {
        let one = [personal("me", "octo")];
        assert!(matches!(
            narrow_connections_by_account(Cow::Borrowed(&one), "github.com", Some(CLONE)),
            Cow::Borrowed(_)
        ));
        let two = [personal("me", "octo"), app_on_all("acme-app", "acme")];
        assert_eq!(
            narrow_connections_by_account(Cow::Borrowed(&two), "github.com", None).len(),
            2
        );
    }

    #[test]
    fn a_connection_with_no_metadata_is_never_chosen_by_account() {
        let mut bare = app_on_all("acme-app", "acme");
        bare.metadata = None;
        let conns = [bare, personal("me", "octo")];
        assert_eq!(narrowed(&conns, "github.com", CLONE), ["me"]);
    }

    /// Through the resolver itself: the account picks the winner where two
    /// GitHub services used to be refused as `multiple_services`, and a pin
    /// still wins over it.
    #[tokio::test]
    async fn the_resolver_serves_the_account_and_a_pin_still_wins() {
        use super::super::{
            AppConnectionResult, AppResolve, AppResolveKind, PolicyEngine, PolicyEngineExt,
        };

        let engine = PolicyEngine::test_stub();
        let store = cache::in_memory();
        // A stored credential the preview never reads: it is not a ciphertext.
        let stored = |mut c: db::AppConnectionRow| {
            c.credentials = Some("not a ciphertext".into());
            c
        };
        let conns = [
            stored(personal("me", "octo")),
            stored(app_on_all("acme-app", "acme")),
        ];
        let winner = |host: &'static str, path: &'static str, pin: Option<&'static str>| {
            let (engine, store, conns) = (&engine, &*store, &conns);
            async move {
                match engine
                    .select_app_injection(
                        conns,
                        host,
                        Some(path),
                        pin,
                        "o1",
                        "p1",
                        store,
                        AppResolve(AppResolveKind::Preview),
                    )
                    .await
                    .unwrap()
                {
                    AppConnectionResult::Rules { connection_id, .. } => connection_id,
                    _ => panic!("{host}{path}: not one winner"),
                }
            }
        };
        assert_eq!(
            winner("github.com", CLONE, None).await.as_deref(),
            Some("acme-app")
        );
        assert_eq!(
            winner("api.github.com", "/graphql", None).await.as_deref(),
            Some("me")
        );
        assert_eq!(
            winner("github.com", CLONE, Some("me")).await.as_deref(),
            Some("me")
        );
    }
}
