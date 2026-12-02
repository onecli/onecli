import { getVaultMoveHooks } from "../../providers/hooks/vault-move-hooks";

/**
 * The record of the data move (`data_move_origins`). Each `kind` names one
 * table whose primary key is the id held
 * in `source_id` and `target_id`, never a slug or a `logical_id`. That is
 * what keeps the record's unique safe without `organization_id`.
 *
 * Two kinds name two tables: `secret_scope` and `app_connection_scope`,
 * for an item that became the organization's. Their source is the
 * workspace the item left and their target is the item, each a primary
 * key of its own table (`moveRecordSourceTable`).
 *
 * `vault_unsplit` marked a workspace an earlier run linked as one vault
 * without its split. The move no longer writes it: such a workspace is
 * now merged, and a vault an earlier run marked is planned as any vault
 * whose agents have no profile row. The kind stays here so the rows those
 * runs wrote still read.
 *
 * One constant maps every kind to its table. A kind whose table is not a
 * shared one is named by the build
 * through the move's hook, and is `null` when the build has no such table.
 */
const SHARED_TABLES = {
  vault: "vaults",
  vault_unsplit: "vaults",
  agent: "agents",
  secret: "secrets",
  app_connection: "app_connections",
  rule: "policy_rules",
  item_vault_link: "item_vault_links",
  secret_scope: "secrets",
  app_connection_scope: "app_connections",
} as const;

export type MoveRecordKind = keyof typeof SHARED_TABLES | "vault_access";

/** Every record kind, in a stable order. */
export const MOVE_RECORD_KINDS: readonly MoveRecordKind[] = [
  "vault",
  "vault_unsplit",
  "agent",
  "secret",
  "app_connection",
  "rule",
  "vault_access",
  "item_vault_link",
  "secret_scope",
  "app_connection_scope",
];

/** The table each record kind names, or null when this build has none.
 * For every kind this is the table of `target_id`. */
export const moveRecordTable = (kind: MoveRecordKind): string | null =>
  kind === "vault_access"
    ? getVaultMoveHooks().vaultAccessTable
    : SHARED_TABLES[kind];

/** The table of `source_id`: the same table, except for an item that
 * became the organization's, whose source is the workspace it left. */
export const moveRecordSourceTable = (kind: MoveRecordKind): string | null =>
  kind === "secret_scope" || kind === "app_connection_scope"
    ? SHARED_TABLES.vault
    : moveRecordTable(kind);

/** The kinds the move writes. The test pins each to a table. */
export const KINDS_WRITTEN_BY_MOVE: readonly MoveRecordKind[] = [
  "vault",
  "agent",
  "rule",
  "secret",
  "app_connection",
];

/**
 * The kinds the move writes in this build: the ones above, `vault_access`
 * when the build names its table, and `item_vault_link` with the two
 * scope kinds when the build can give a vault one of the organization's
 * items. A build without either writes no such row, so it never writes
 * the kind.
 *
 * An `item_vault_link` record's source is the item, and its target is the
 * row that gives a vault the item.
 */
export const kindsWrittenByMove = (): readonly MoveRecordKind[] => {
  const kinds: MoveRecordKind[] = [...KINDS_WRITTEN_BY_MOVE];
  if (moveRecordTable("vault_access") !== null) kinds.push("vault_access");
  if (getVaultMoveHooks().linkItems) {
    kinds.push("item_vault_link", "secret_scope", "app_connection_scope");
  }
  return kinds;
};

/** One record row, before the run id is added. */
export interface MoveRecordRow {
  kind: MoveRecordKind;
  sourceId: string;
  targetId: string;
}
