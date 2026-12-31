//! The links the gateway gives a person, in one place.
//!
//! Every answer that names something a person can fix carries one link, in
//! its `url` field: the error bodies of `crate::response` and the answers of
//! `crate::connect::check` both build it here, so a check and the real
//! request it stands for can never point at two different pages.

use context::{dashboard_url, vault_link};
use percent_encoding::{utf8_percent_encode, AsciiSet, PercentEncode, NON_ALPHANUMERIC};

/// Everything but the unreserved characters of a URL (letters, digits,
/// `-`, `.`, `_`, `~`) is encoded. An id or a host name then reads in a
/// link as it is written: these links are printed for a person.
const QUERY_VALUE: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// `value` as the value of a query parameter in a link the gateway builds.
fn query_value(value: &str) -> PercentEncode<'_> {
    utf8_percent_encode(value, QUERY_VALUE)
}

/// Where a person adds what serves `hostname` + `path` to the vault: the
/// connect flow of the app that owns it, else the new key form with the
/// host filled in. The agent session that asked rides along, so the page
/// that ends the connect can offer to let it use what was added. The link
/// itself gives the session nothing: a person does, on that page.
#[must_use]
pub fn add(hostname: &str, path: &str, vault_id: Option<&str>, session_id: Option<&str>) -> String {
    let what = match apps::guidance_provider_for(hostname, path) {
        Some((provider, _)) => provider.to_string(),
        None => query_value(hostname).to_string(),
    };
    let asked_by = session_id
        .map(|id| format!("&session={}", query_value(id)))
        .unwrap_or_default();
    vault_link(dashboard_url(), vault_id, &format!("?add={what}{asked_by}"))
}

/// The session's page, where a person adds a service to it and reviews its
/// rules, or the vault when no session is known.
#[must_use]
pub fn session(session_id: Option<&str>, vault_id: Option<&str>) -> String {
    let query = session_id
        .map(|id| format!("?session={}", query_value(id)))
        .unwrap_or_default();
    vault_link(dashboard_url(), vault_id, &query)
}

/// The page of one service of a vault, where a person sets its permission
/// or enters its value again.
#[must_use]
pub fn service(service_id: &str, vault_id: Option<&str>) -> String {
    vault_link(
        dashboard_url(),
        vault_id,
        &format!("?service={}", query_value(service_id)),
    )
}

/// The reconnect flow of exactly one connected account.
#[must_use]
pub fn reconnect(service_id: &str, vault_id: Option<&str>) -> String {
    vault_link(
        dashboard_url(),
        vault_id,
        &format!("?reconnect={}", query_value(service_id)),
    )
}

/// The page where a person reviews what an agent session may do: the
/// session's page, as a policy block links it.
#[must_use]
pub fn policy(session_id: Option<&str>, vault_id: Option<&str>) -> String {
    session(session_id, vault_id)
}

/// The page where a person answers what an agent session waits on, the
/// same address the API gives (`approvalPageUrl` in its `dashboard-url.ts`).
#[must_use]
pub fn approve(session_id: &str, vault_id: &str) -> String {
    format!(
        "{}/approve/{}/{}",
        dashboard_url(),
        query_value(vault_id),
        query_value(session_id)
    )
}

/// The GitHub app's page, naming the organization (`org_access=<org>`) so
/// the account card can highlight it.
#[must_use]
pub fn github_org_access(org: &str, vault_id: Option<&str>) -> String {
    vault_link(
        dashboard_url(),
        vault_id,
        &format!(
            "?add={}&org_access={}",
            crate::github_org_access::GITHUB_OAUTH_PROVIDER,
            query_value(org)
        ),
    )
}

/// The app a service or a request is for, as (id, name): the service's
/// own app when it has one, else the app that owns `hostname` + `path`.
/// `None` for a host no app owns.
#[must_use]
pub fn app_for<'a>(
    provider: Option<&'a str>,
    hostname: &str,
    path: &str,
) -> Option<(&'a str, &'a str)> {
    match provider {
        Some(p) => Some((p, apps::display_name_for_provider(p).unwrap_or(p))),
        None => apps::guidance_provider_for(hostname, path),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_encode_what_they_carry() {
        let base = dashboard_url();
        assert_eq!(
            add("api.internal.example", "/", Some("v1"), None),
            format!("{base}/v/v1?add=api.internal.example")
        );
        assert_eq!(
            add("api.internal.example", "/", Some("v1"), Some("s 1")),
            format!("{base}/v/v1?add=api.internal.example&session=s%201")
        );
        assert_eq!(
            session(Some("s 1"), Some("v1")),
            format!("{base}/v/v1?session=s%201")
        );
        assert_eq!(session(None, Some("v1")), format!("{base}/v/v1"));
        assert_eq!(approve("s 1", "v1"), format!("{base}/approve/v1/s%201"));
        assert_eq!(
            service("a&b", Some("v1")),
            format!("{base}/v/v1?service=a%26b")
        );
        assert_eq!(
            reconnect("c1", Some("v1")),
            format!("{base}/v/v1?reconnect=c1")
        );
        assert_eq!(policy(Some("s"), None), base);
    }

    #[test]
    fn add_opens_the_app_that_owns_the_host() {
        assert_eq!(
            add("api.resend.com", "/emails", Some("v1"), Some("ses-1")),
            format!("{}/v/v1?add=resend&session=ses-1", dashboard_url())
        );
        // Without a vault there is no page to name a session on.
        assert_eq!(
            add("api.resend.com", "/emails", None, Some("ses-1")),
            dashboard_url()
        );
    }

    #[test]
    fn app_for_prefers_the_service_s_own_app() {
        assert_eq!(
            app_for(None, "api.resend.com", "/emails"),
            Some(("resend", "Resend"))
        );
        assert_eq!(app_for(None, "api.internal.example", "/"), None);
        let (id, _) = app_for(Some("resend"), "api.internal.example", "/").unwrap();
        assert_eq!(id, "resend");
    }
}
