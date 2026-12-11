//! The owner cells of every encrypted column the gateway reads or writes.
//! Table and column are constants, never taken from input. The TypeScript
//! twin is `packages/api/src/lib/ciphertext-owners.ts`, and the names must
//! match it.
//!
//! FROZEN: these are names inside the sealed additional data, not live table
//! names. Never derive them from the schema, and never change them when a
//! table or column is renamed (`vault_connections` is now `external_sources`,
//! and its name here stayed): a
//! changed name orphans every stored value sealed under the old one. The
//! `names_are_frozen` test pins them.

use crate::CiphertextOwner;

/// One encrypted column: its table and column, as named in the database.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cell {
    pub table: &'static str,
    pub column: &'static str,
}

impl Cell {
    /// The owner of this column's value in one row of one organization.
    pub fn owner<'a>(&self, org_id: &'a str, row_id: &'a str) -> CiphertextOwner<'a> {
        CiphertextOwner {
            org_id,
            table: self.table,
            row_id,
            column: self.column,
        }
    }
}

/// `secrets.encrypted_value`.
pub const SECRET_VALUE: Cell = Cell {
    table: "secrets",
    column: "encrypted_value",
};

/// `app_connections.credentials`.
pub const APP_CONNECTION_CREDENTIALS: Cell = Cell {
    table: "app_connections",
    column: "credentials",
};

/// `app_configs.credentials`.
pub const APP_CONFIG_CREDENTIALS: Cell = Cell {
    table: "app_configs",
    column: "credentials",
};

/// A field inside `external_sources.connection_data` (JSON), under the
/// table's first name, `vault_connections`. The column
/// is `connectionData.<field>`, so each field is its own constant.
pub const fn external_source_field(column: &'static str) -> Cell {
    Cell {
        table: "vault_connections",
        column,
    }
}

/// The 1Password service account token.
pub const EXTERNAL_SOURCE_ONEPASSWORD_TOKEN: Cell =
    external_source_field("connectionData.encrypted_service_account_token");

/// The Keeper Secrets Manager client config (`{"encrypted_ksm_config": ...}`).
pub const EXTERNAL_SOURCE_KEEPERSECURITY_CONFIG: Cell =
    external_source_field("connectionData.encrypted_ksm_config");

/// The Bitwarden pairing data (`{"encrypted": ...}`).
pub const EXTERNAL_SOURCE_BITWARDEN_PAIRING: Cell =
    external_source_field("connectionData.encrypted");

/// The gateway's own sealed cache entries. They are not database rows: the
/// organization is the one the cache key is for, and the row is the full
/// cache key, so a blob opens only under the key it was stored under
/// (`proxy::connect::sealed::CacheSlot`).
pub const GATEWAY_CACHE: Cell = Cell {
    table: "gateway_cache",
    column: "sealed",
};

/// An owner for tests that seal or open old-format values, which open for
/// any owner. A test about owner binding builds its own owners instead.
pub const TEST_OWNER: CiphertextOwner<'static> = CiphertextOwner {
    org_id: "org-test",
    table: "test_table",
    row_id: "row-test",
    column: "test_column",
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_frozen() {
        let pins = [
            (SECRET_VALUE, "secrets", "encrypted_value"),
            (APP_CONNECTION_CREDENTIALS, "app_connections", "credentials"),
            (APP_CONFIG_CREDENTIALS, "app_configs", "credentials"),
            (
                EXTERNAL_SOURCE_ONEPASSWORD_TOKEN,
                "vault_connections",
                "connectionData.encrypted_service_account_token",
            ),
            (
                EXTERNAL_SOURCE_KEEPERSECURITY_CONFIG,
                "vault_connections",
                "connectionData.encrypted_ksm_config",
            ),
            (
                EXTERNAL_SOURCE_BITWARDEN_PAIRING,
                "vault_connections",
                "connectionData.encrypted",
            ),
            (GATEWAY_CACHE, "gateway_cache", "sealed"),
        ];
        for (cell, table, column) in pins {
            assert_eq!((cell.table, cell.column), (table, column));
        }
    }

    #[test]
    fn every_cell_makes_a_valid_owner() {
        for cell in [
            SECRET_VALUE,
            APP_CONNECTION_CREDENTIALS,
            APP_CONFIG_CREDENTIALS,
            EXTERNAL_SOURCE_ONEPASSWORD_TOKEN,
            EXTERNAL_SOURCE_KEEPERSECURITY_CONFIG,
            EXTERNAL_SOURCE_BITWARDEN_PAIRING,
            GATEWAY_CACHE,
        ] {
            let aad = cell.owner("org_1", "row_1").aad("k1").expect("valid owner");
            assert!(aad.starts_with("onecli:v2|key=k1|org=org_1|"));
            assert!(aad.contains(&format!("|table={}|", cell.table)));
            assert!(aad.ends_with(&format!("|col={}", cell.column)));
        }
    }
}
