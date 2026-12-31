//! The change signal: tells every API process that a vault's request log
//! changed, so a dashboard that shows it reads it again.
//!
//! The request log is written here and read by the API, which never sees a
//! request happen. So once a flush window's rows are written, one PostgreSQL
//! `NOTIFY` goes out on [`CHANNEL`] for each vault the window touched. Every
//! API process listens there.
//!
//! The message is a JSON object with `v` (the version, 1), `org` (the
//! organization's id) and `vault` (the vault's id), and nothing else: never a
//! host, a path, a session's name or a value. It says where to look. Who may
//! look is still the API's to check, on every read.
//!
//! Best effort. A signal that is not sent, or that nobody hears, loses
//! nothing: the rows are in the table, and the next read finds them.

use std::collections::HashSet;

use serde_json::json;
use sqlx::PgPool;

/// The channel the message travels on.
pub const CHANNEL: &str = "onecli_changes";

/// The message's only version.
const VERSION: u32 = 1;

/// One message for each vault named, in first-seen order. `vaults` holds an
/// organization's id and a vault's id, as the events of a flush window carry
/// them. A pair with either id empty names nothing to read again.
#[must_use]
pub fn messages<'a>(vaults: impl IntoIterator<Item = (&'a str, &'a str)>) -> Vec<String> {
    let mut seen = HashSet::new();
    vaults
        .into_iter()
        .filter(|(org, vault)| !org.is_empty() && !vault.is_empty())
        .filter(|pair| seen.insert(*pair))
        .map(|(org, vault)| json!({ "v": VERSION, "org": org, "vault": vault }).to_string())
        .collect()
}

/// Send the messages, all in one statement. The channel and every message
/// are bind values.
///
/// # Errors
/// Returns the database error. Do not log its potentially sensitive details.
pub async fn notify(pool: &PgPool, messages: &[String]) -> Result<(), sqlx::Error> {
    if messages.is_empty() {
        return Ok(());
    }
    sqlx::query("SELECT pg_notify($1, message) FROM UNNEST($2::text[]) AS t(message)")
        .bind(CHANNEL)
        .bind(messages)
        .execute(pool)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;

    fn read(message: &str) -> Value {
        serde_json::from_str(message).expect("a message is JSON")
    }

    #[test]
    fn a_vault_is_named_once_however_many_requests_it_had() {
        let sent = messages([("org1", "v1"), ("org1", "v2"), ("org1", "v1")]);
        assert_eq!(
            sent.iter().map(|m| read(m)).collect::<Vec<_>>(),
            vec![
                json!({ "v": 1, "org": "org1", "vault": "v1" }),
                json!({ "v": 1, "org": "org1", "vault": "v2" }),
            ]
        );
    }

    /// The API reads the message strictly: a key more or less and it is
    /// dropped. So the keys are pinned here, on the side that writes them.
    #[test]
    fn a_message_holds_the_version_and_the_two_ids_and_nothing_else() {
        let sent = messages([("org1", "v1")]);
        let message = read(&sent[0]);
        let mut keys: Vec<&String> = message.as_object().expect("an object").keys().collect();
        keys.sort();
        assert_eq!(keys, ["org", "v", "vault"]);
    }

    #[test]
    fn the_same_vault_id_in_two_organizations_is_two_messages() {
        assert_eq!(messages([("org1", "v1"), ("org2", "v1")]).len(), 2);
    }

    #[test]
    fn an_event_with_no_organization_or_no_vault_names_nothing() {
        assert!(messages([("", "v1"), ("org1", "")]).is_empty());
        assert!(messages([]).is_empty());
    }

    /// An id is never trusted to be plain: it is written as a JSON string.
    #[test]
    fn an_id_is_escaped_as_json() {
        let sent = messages([("org\"1", "v\\1")]);
        assert_eq!(
            read(&sent[0]),
            json!({ "v": 1, "org": "org\"1", "vault": "v\\1" })
        );
    }
}
