import { db, type Prisma } from "@onecli/db";
import type { CiphertextOwner } from "./ciphertext-v2";

/**
 * The one place each shared encrypted column's owner table and column are
 * named. They are constants, never taken from input. A column in private
 * code names its own pair next to its service, the same way. The Rust twin
 * is `apps/gateway/crates/crypto/src/owners.rs`, and the names must match.
 *
 * FROZEN: these are names inside the sealed additional data, not live table
 * names. Never read them from Prisma's `@@map`, and never change them when
 * a table or column is renamed: a changed name orphans every stored value
 * sealed under the old one. `ciphertext-owners.test.ts` pins them.
 */
export const CIPHERTEXT_COLUMNS = {
  secret: { table: "secrets", column: "encrypted_value" },
  appConnection: { table: "app_connections", column: "credentials" },
  appConfig: { table: "app_configs", column: "credentials" },
  cliAuthSession: { table: "cli_auth_sessions", column: "key_ciphertext" },
  // A key's earlier value. The table name is the one sealed inside every
  // stored version (frozen, see above), not the live table. Sealed for its
  // version row, so it never opens
  // as the service's value, and the service's never opens as a version.
  serviceVersion: { table: "item_versions", column: "encrypted_value" },
} as const;

export type CiphertextColumn = keyof typeof CIPHERTEXT_COLUMNS;

/**
 * The sealed fields inside `external_sources.connection_data` (JSON).
 * Only the gateway seals and opens them. The names are a twin of the Rust
 * constants `EXTERNAL_SOURCE_ONEPASSWORD_TOKEN`,
 * `EXTERNAL_SOURCE_BITWARDEN_PAIRING` and `EXTERNAL_SOURCE_BITWARDEN_TOKEN`,
 * FROZEN like the names above, and `ciphertext-owners.test.ts` reads the
 * Rust file to prove they match. Nothing writes `bitwardenPairing` any more
 * (the Agent Access pairing). It stays for the rows that still hold one.
 * `table` is that frozen name, not the live table: the table was called
 * `vault_connections` when these fields were first sealed.
 */
export const EXTERNAL_SOURCE_CELLS = {
  onepasswordToken: {
    table: "vault_connections",
    column: "connectionData.encrypted_service_account_token",
  },
  bitwardenPairing: {
    table: "vault_connections",
    column: "connectionData.encrypted",
  },
  bitwardenToken: {
    table: "vault_connections",
    column: "connectionData.encrypted_access_token",
  },
} as const;

/** A table and column pair, as in `CIPHERTEXT_COLUMNS`. */
export interface CiphertextCell {
  readonly table: string;
  readonly column: string;
}

/** The owner of one encrypted cell. */
export const ciphertextOwner = (
  target: CiphertextColumn | CiphertextCell,
  orgId: string,
  rowId: string,
): CiphertextOwner => {
  const cell = typeof target === "string" ? CIPHERTEXT_COLUMNS[target] : target;
  return { orgId, rowId, table: cell.table, column: cell.column };
};

/** Where a scoped row lives: its organization, or the workspace it belongs to. */
export interface OwnerScope {
  organizationId?: string | null;
  workspaceId?: string | null;
}

/**
 * The organization a scoped row belongs to: its own organization id, or
 * that of its workspace. Throws when neither resolves, so
 * nothing is ever sealed or opened for an empty organization.
 */
export const ownerOrgId = async (
  scope: OwnerScope,
  executor: Prisma.TransactionClient = db,
): Promise<string> => {
  if (scope.organizationId) return scope.organizationId;
  if (scope.workspaceId) {
    const workspace = await executor.workspace.findUnique({
      where: { id: scope.workspaceId },
      select: { organizationId: true },
    });
    if (workspace) return workspace.organizationId;
  }
  throw new Error("ciphertext owner has no organization");
};

/** The owner of a scoped row's encrypted cell, resolving its organization. */
export const scopedOwner = async (
  target: CiphertextColumn,
  scope: OwnerScope,
  rowId: string,
  executor: Prisma.TransactionClient = db,
): Promise<CiphertextOwner> =>
  ciphertextOwner(target, await ownerOrgId(scope, executor), rowId);
