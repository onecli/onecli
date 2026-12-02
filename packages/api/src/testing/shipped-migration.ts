import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * A shipped migration's SQL, readable on today's database.
 *
 * A migration file is frozen: it names tables and columns as they were on
 * the day it shipped. The proof database has every migration, including
 * `20261201134500_rename_tables_v3`, which renamed some of them. So a proof
 * that runs an older migration's SQL again has to say today's names.
 *
 * The old and new names are read from that migration's own statements, so
 * this file cannot disagree with it. `withTodaysNames` rewrites exactly the
 * quoted names it renamed, and nothing else. A migration made after the
 * rename already has today's names and comes back unchanged.
 */
const RENAME_MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../db/prisma/migrations/20261201134500_rename_tables_v3/migration.sql",
);

const NAME = `"([a-z_0-9]+)"`;
const TABLE_RENAME = new RegExp(
  `^ALTER TABLE ${NAME} RENAME TO ${NAME};$`,
  "gm",
);
const COLUMN_RENAME = new RegExp(
  `^ALTER TABLE ${NAME} RENAME COLUMN ${NAME} TO ${NAME};$`,
  "gm",
);

/**
 * Tables that had a `workspace_id` the rename left alone: `api_keys` and
 * `budgets` were dropped after the rename, and `user_provisions` before it.
 * A statement that names one of them keeps that column as written.
 */
const KEEPS_WORKSPACE_ID = ["api_keys", "budgets", "user_provisions"];

interface Renames {
  tables: ReadonlyMap<string, string>;
  columns: ReadonlyMap<string, string>;
}

const readRenames = (): Renames => {
  const sql = readFileSync(RENAME_MIGRATION, "utf8");
  const tables = new Map<string, string>();
  for (const [, from, to] of sql.matchAll(TABLE_RENAME)) {
    if (from !== undefined && to !== undefined) tables.set(from, to);
  }
  const columns = new Map<string, string>();
  for (const [, , from, to] of sql.matchAll(COLUMN_RENAME)) {
    if (from === undefined || to === undefined) continue;
    const seen = columns.get(from);
    // One old column name, one new name, on every table that had it.
    if (seen !== undefined && seen !== to) {
      throw new Error(`shipped-migration: ${from} was renamed two ways`);
    }
    columns.set(from, to);
  }
  if (tables.size === 0 || columns.size === 0) {
    throw new Error("shipped-migration: no rename was read");
  }
  return { tables, columns };
};

const RENAMES = readRenames();
const QUOTED_NAME = /"([a-z_0-9]+)"/g;

const renamed = (piece: string): string => {
  // Decided on the statement itself, not on a comment above it.
  const code = piece
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  const keepsWorkspaceId = KEEPS_WORKSPACE_ID.some((table) =>
    code.includes(`"${table}"`),
  );
  return piece.replace(QUOTED_NAME, (whole, name: string) => {
    const table = RENAMES.tables.get(name);
    if (table !== undefined) return `"${table}"`;
    if (name === "workspace_id" && keepsWorkspaceId) return whole;
    const column = RENAMES.columns.get(name);
    return column === undefined ? whole : `"${column}"`;
  });
};

/**
 * The SQL with every retired quoted name replaced by today's. The text is
 * taken one statement at a time (split on `;`, which also splits the body
 * of a `DO` block), so the `workspace_id` exception is decided per
 * statement.
 */
export const withTodaysNames = (sql: string): string =>
  sql.split(";").map(renamed).join(";");
