import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Migration `20261201134500_rename_tables_v3` gave seven tables and sixteen
// columns new names, and `20261201185042_drop_api_keys`,
// `20261210183914_remove_access_requests` and
// `20261215132058_drop_demo_sandboxes` each removed a table.
// Raw SQL is a string, so the compiler does not notice a statement that
// still says an old name: it fails when it runs. This fails first, on:
//
//  - the Prisma schema mapping a model or a field to a retired name;
//  - a retired or dropped table name after a SQL keyword, anywhere in the
//    source;
//  - a retired column name on a line that reads as SQL (it holds an upper
//    case SQL keyword).
//
// A comment line is skipped, and so is a name in single quotes (in SQL that
// is a value, as in a catalog lookup, not a column).
//
// Migration `20261207194257_services_agent_sessions` did the same again:
// it renamed four tables and twelve columns (eight names, `agent_id` on
// five tables), dropped five tables (`agents` among them) and three
// columns. Its names are checked the same way, with one left out:
// `audit_logs.service` became `resource`, and "service" is a word of every
// other line, so that one column is not looked for.
//
// `20261202115614_drop_old_agent_token` removed two columns of `agents`,
// and this file once looked for them on lines of SQL that name `agents`.
// The table itself is gone now, and any SQL that names it fails the check
// above, so that half was taken out.
//
// The names are read from the migrations themselves. Its limit: a
// retired column on a line of SQL with no keyword of its own (one column of
// a SELECT list, say) is not seen. The tests that run that SQL on a real
// database are what catch it.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = "packages/db/prisma/migrations/";
const RENAME = `${MIGRATIONS}20261201134500_rename_tables_v3/migration.sql`;
const DROP = `${MIGRATIONS}20261201185042_drop_api_keys/migration.sql`;
const REMOVE_ACCESS_REQUESTS = `${MIGRATIONS}20261210183914_remove_access_requests/migration.sql`;
const DROP_DEMO_SANDBOXES = `${MIGRATIONS}20261215132058_drop_demo_sandboxes/migration.sql`;
const LONG_LIVED_AGENTS = `${MIGRATIONS}20261220184750_long_lived_agents/migration.sql`;
/** The migrations that drop a table. */
const DROPS = [
  DROP,
  REMOVE_ACCESS_REQUESTS,
  DROP_DEMO_SANDBOXES,
  LONG_LIVED_AGENTS,
];
const SERVICES = `${MIGRATIONS}20261207194257_services_agent_sessions/migration.sql`;
const SCHEMA = "packages/db/prisma/schema.prisma";

const SOURCE = /\.(?:[cm]?[jt]sx?|rs|sql|sh|ya?ml)$/;

/** Files that say a retired name on purpose, each with its reason. */
const ON_PURPOSE = new Map([
  [
    "scripts/retired-db-names.test.mjs",
    "this file: the examples its own checks are tried on",
  ],
  [
    "packages/api/src/services/vault-create-scan.test.ts",
    "its scan counts a raw insert under the table's old name too",
  ],
]);

/**
 * Files that name a dropped table as SQL on purpose, each with its reason.
 * Most are the proof of a migration that ran while the table existed, which
 * has to build the table again to run it.
 */
const NAMES_A_DROPPED_TABLE = new Map([
  [
    "scripts/retired-db-names.test.mjs",
    "this file: the examples its own checks are tried on",
  ],
  [
    "packages/api/src/testing/old-api-keys-table.ts",
    "the table as it was, for the proofs that build it again",
  ],
  [
    "packages/api/src/services/drop-api-keys-migration.pg.test.ts",
    "the proof of the migration that drops the table",
  ],
  [
    "packages/api/src/services/remove-access-requests-migration.pg.test.ts",
    "the proof of the migration that drops the table",
  ],
  [
    "packages/api/src/services/drop-demo-sandboxes-migration.pg.test.ts",
    "the proof of the migration that drops the table",
  ],
  [
    "packages/api/src/services/services-agent-sessions-migration.pg.test.ts",
    "the proof of an older migration, run on the tables as they were",
  ],
  [
    "packages/api/src/services/long-lived-agents-migration.pg.test.ts",
    "the proof of the migration that drops the table",
  ],
]);

/**
 * Files that say a name the services migration retired, as SQL or in words
 * that read like it, each with its reason.
 */
const NAMES_A_SERVICES_RETIRED_NAME = new Map([
  [
    "scripts/retired-db-names.test.mjs",
    "this file: the examples its own checks are tried on",
  ],
  [
    "packages/api/src/services/drop-old-agent-token-migration.pg.test.ts",
    "the proof of an older migration, which builds the agents table again",
  ],
  [
    "packages/api/src/services/profiles-for-skipped-vaults-migration.pg.test.ts",
    "the proof of the migration just before it, run on the tables as they were",
  ],
]);

/**
 * A file outside this list says so itself, in a comment with its reason:
 * `retired-db-names: on purpose`. For a file this list cannot name.
 */
const SAYS_ON_PURPOSE = /retired-db-names: on purpose\b/;

/** A retired column too common a word to look for, with its reason. */
const TOO_COMMON = new Map([
  ["service", "audit_logs.service became resource: the word is everywhere"],
]);

/**
 * Tables whose `workspace_id` the migration left alone. All three have been
 * dropped since, and each is rebuilt by a migration proof. SQL that names
 * one of them, on the line or just above it, may say the column.
 */
const KEEPS_WORKSPACE_ID = ["api_keys", "budgets", "user_provisions"];
const LINES_ABOVE = 3;

const NAME = `"([a-z_0-9]+)"`;
/** The tables a migration drops, in the order it drops them. */
const readDrops = (sql) =>
  [...sql.matchAll(new RegExp(`^DROP TABLE ${NAME};$`, "gm"))].map((m) => m[1]);
const readRenames = (sql) => ({
  tables: [
    ...sql.matchAll(
      new RegExp(`^ALTER TABLE ${NAME} RENAME TO ${NAME};$`, "gm"),
    ),
  ].map((m) => m[1]),
  columns: [
    ...new Set(
      [
        ...sql.matchAll(
          new RegExp(
            `^ALTER TABLE ${NAME} RENAME COLUMN ${NAME} TO ${NAME};$`,
            "gm",
          ),
        ),
      ].map((m) => m[2]),
    ),
  ],
});

/** Every column a migration drops with a statement of its own. */
const readColumnDrops = (sql) => [
  ...new Set(
    [
      ...sql.matchAll(
        new RegExp(`^ALTER TABLE ${NAME} DROP COLUMN ${NAME};$`, "gm"),
      ),
    ].map((m) => m[2]),
  ),
];

const TABLE_KEYWORD = "FROM|JOIN|INTO|UPDATE|TABLE|ON|REFERENCES|USING";
const SQL_KEYWORD =
  /\b(?:SELECT|FROM|WHERE|JOIN|ON|AND|OR|SET|INSERT|INTO|UPDATE|DELETE|VALUES|RETURNING|BY|IN|IS|IF|NEW|OLD)\b/;
/** A line that is only a comment, in any of the scanned languages. */
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*|#|--)/;

/** One of `tables` right after a SQL keyword, quoted or not. */
const tableAfterKeyword = (tables) =>
  new RegExp(
    `\\b(?:${TABLE_KEYWORD})\\s+(?:ONLY\\s+)?(?:public\\.)?"?(?:${tables.join("|")})"?(?![a-z_0-9])`,
    "i",
  );

/** The lines of `text` that name one of `tables` as SQL, as `line: text`. */
const droppedIn = (text, tables) => {
  const afterKeyword = tableAfterKeyword(tables);
  return text
    .split("\n")
    .flatMap((line, i) =>
      !COMMENT_LINE.test(line) && afterKeyword.test(line)
        ? [`${i + 1}: ${line.trim().slice(0, 110)}`]
        : [],
    );
};

/** The lines of `text` that say a retired name as SQL, as `line: text`. */
const retiredIn = (text, { tables, columns }) => {
  const afterKeyword = tableAfterKeyword(tables);
  const column = new RegExp(
    `(?<![a-z_0-9'])(?:${columns.join("|")})(?![a-z_0-9'])`,
  );
  const keeps = new RegExp(`\\b(?:${KEEPS_WORKSPACE_ID.join("|")})\\b`);
  const lines = text.split("\n");
  const found = [];
  lines.forEach((line, i) => {
    if (COMMENT_LINE.test(line)) return;
    const near = lines.slice(Math.max(0, i - LINES_ABOVE), i + 1).join("\n");
    const bad =
      afterKeyword.test(line) ||
      (SQL_KEYWORD.test(line) && column.test(line) && !keeps.test(near));
    if (bad) found.push(`${i + 1}: ${line.trim().slice(0, 110)}`);
  });
  return found;
};

const tracked = () =>
  execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  )
    .split("\0")
    .filter((file) => file && existsSync(join(ROOT, file)));

const renames = readRenames(readFileSync(join(ROOT, RENAME), "utf8"));
const dropped = DROPS.flatMap((file) =>
  readDrops(readFileSync(join(ROOT, file), "utf8")),
);

const servicesSql = readFileSync(join(ROOT, SERVICES), "utf8");
const servicesRenames = readRenames(servicesSql);
const servicesDroppedTables = readDrops(servicesSql);
const servicesDroppedColumns = readColumnDrops(servicesSql);
/** Every table and column the services migration retired, one way or another. */
const servicesRetired = {
  tables: [...servicesRenames.tables, ...servicesDroppedTables],
  columns: [...servicesRenames.columns, ...servicesDroppedColumns].filter(
    (column) => !TOO_COMMON.has(column),
  ),
};

test("the services migration's retired names are read", () => {
  assert.deepEqual(servicesRenames.tables, [
    "agent_signups",
    "signup_throttles",
    "item_versions",
    "item_vault_links",
  ]);
  assert.deepEqual(servicesDroppedTables, [
    "access_profile_agents",
    "agent_credentials",
    "connect_tokens",
    "agents",
    "data_move_origins",
  ]);
  assert.deepEqual([...servicesRenames.columns].sort(), [
    "agent_id",
    "agent_name",
    "item_id",
    "item_ids",
    "item_scope",
    "max_agents_override",
    "service",
    "service_actor",
  ]);
  assert.deepEqual(servicesDroppedColumns, [
    "agent_id",
    "personal_user_id",
    "credential_id",
  ]);
  assert.ok(!servicesRetired.columns.includes("service"));
});

test("the Prisma schema maps nothing to a name the services migration retired", () => {
  const schema = readFileSync(join(ROOT, SCHEMA), "utf8");
  const offenders = [];
  let model = "";
  schema.split("\n").forEach((line, i) => {
    const opened = /^model\s+(\w+)\s*\{/.exec(line);
    if (opened) model = opened[1];
    const table = /@@map\("([a-z_0-9]+)"\)/.exec(line)?.[1];
    if (table && servicesRetired.tables.includes(table))
      offenders.push(`${i + 1}: model ${model} is mapped to ${table}`);
    const column = /@map\("([a-z_0-9]+)"\)/.exec(line)?.[1];
    if (column && servicesRetired.columns.includes(column))
      offenders.push(`${i + 1}: ${model} maps a field to ${column}`);
  });
  assert.deepEqual(offenders, [], offenders.join("\n"));
});

test("no SQL in the source says a name the services migration retired", () => {
  const offenders = tracked()
    .filter(
      (file) =>
        SOURCE.test(file) &&
        !file.startsWith(MIGRATIONS) &&
        !NAMES_A_SERVICES_RETIRED_NAME.has(file),
    )
    .flatMap((file) => {
      const text = readFileSync(join(ROOT, file), "utf8");
      if (SAYS_ON_PURPOSE.test(text)) return [];
      return retiredIn(text, servicesRetired).map((hit) => `${file}:${hit}`);
    });
  assert.deepEqual(
    offenders,
    [],
    `SQL that names a table or column retired by ${SERVICES}:\n${offenders.join("\n")}`,
  );
});

test("the check sees a name the services migration retired, and leaves the rest alone", () => {
  const hits = (text) => retiredIn(text, servicesRetired).length;
  // A renamed or dropped table after a keyword.
  assert.equal(hits("SELECT id FROM agents WHERE id = $1"), 1);
  assert.equal(hits('DELETE FROM "agent_credentials" WHERE id = $1'), 1);
  assert.equal(hits("insert into agent_signups (id) values ($1)"), 1);
  assert.equal(hits("LEFT JOIN item_vault_links l ON l.vault_id = v.id"), 1);
  assert.equal(hits("UPDATE signup_throttles SET count = count + 1"), 1);
  // A renamed or dropped column on a line of SQL.
  assert.equal(hits("WHERE r.agent_id = $1 AND r.vault_id = $2"), 1);
  assert.equal(hits("SELECT item_ids FROM request_logs"), 1);
  assert.equal(hits("WHERE l.item_scope = 'all_vaults'"), 1);
  assert.equal(hits("UPDATE organizations SET max_agents_override = 5"), 1);
  assert.equal(hits("SELECT service_actor FROM audit_logs"), 1);
  assert.equal(hits("WHERE v.personal_user_id IS NOT NULL"), 1);
  // Today's names.
  assert.equal(hits("SELECT id FROM agent_sessions WHERE id = $1"), 0);
  assert.equal(hits("SELECT service_ids FROM request_logs"), 0);
  assert.equal(hits("WHERE r.agent_session_id = $1 AND r.vault_id = $2"), 0);
  assert.equal(hits("WHERE l.service_scope = 'all_vaults'"), 0);
  assert.equal(
    hits("UPDATE organizations SET max_live_sessions_override = 5"),
    0,
  );
  // The one column left out, said here so the choice is seen.
  assert.equal(hits("SELECT service FROM audit_logs"), 0);
  // The same words in code, as a value, and in a comment.
  assert.equal(hits("const agent_id = row.agent_id;"), 0);
  assert.equal(hits("AND column_name IN ('agent_id', 'item_ids')"), 0);
  assert.equal(hits("-- SELECT id FROM agents"), 0);
});

test("the migration's renames are read", () => {
  assert.equal(renames.tables.length, 7);
  assert.ok(renames.tables.includes("workspaces"));
  assert.ok(renames.columns.includes("workspace_id"));
  assert.ok(renames.columns.length >= 5);
});

test("the dropped tables are read", () => {
  assert.deepEqual(dropped, [
    "api_keys",
    "access_requests",
    "demo_sandboxes",
    "agent_session_requests",
  ]);
});

test("the Prisma schema maps nothing to a retired name", () => {
  const schema = readFileSync(join(ROOT, SCHEMA), "utf8");
  const offenders = [];
  let model = "";
  schema.split("\n").forEach((line, i) => {
    const opened = /^model\s+(\w+)\s*\{/.exec(line);
    if (opened) model = opened[1];
    const table = /@@map\("([a-z_0-9]+)"\)/.exec(line)?.[1];
    if (table && renames.tables.includes(table))
      offenders.push(`${i + 1}: model ${model} is mapped to ${table}`);
    if (table && dropped.includes(table))
      offenders.push(`${i + 1}: model ${model} is mapped to dropped ${table}`);
    const column = /@map\("([a-z_0-9]+)"\)/.exec(line)?.[1];
    if (!column || !renames.columns.includes(column)) return;
    offenders.push(`${i + 1}: ${model} maps a field to ${column}`);
  });
  assert.deepEqual(offenders, [], offenders.join("\n"));
});

test("no SQL in the source names a dropped table", () => {
  const offenders = tracked()
    .filter(
      (file) =>
        SOURCE.test(file) &&
        !file.startsWith(MIGRATIONS) &&
        !NAMES_A_DROPPED_TABLE.has(file),
    )
    .flatMap((file) =>
      droppedIn(readFileSync(join(ROOT, file), "utf8"), dropped).map(
        (hit) => `${file}:${hit}`,
      ),
    );
  assert.deepEqual(
    offenders,
    [],
    `SQL that names a table dropped by ${DROPS.join(" or ")}:\n${offenders.join("\n")}`,
  );
});

test("no SQL in the source says a retired table or column", () => {
  const offenders = tracked()
    .filter(
      (file) =>
        SOURCE.test(file) &&
        !file.startsWith(MIGRATIONS) &&
        !ON_PURPOSE.has(file),
    )
    .flatMap((file) =>
      retiredIn(readFileSync(join(ROOT, file), "utf8"), renames).map(
        (hit) => `${file}:${hit}`,
      ),
    );
  assert.deepEqual(
    offenders,
    [],
    `SQL that names a table or column renamed by ${RENAME}:\n${offenders.join("\n")}`,
  );
});

test("the check sees a retired name, and leaves the rest alone", () => {
  const hits = (text) => retiredIn(text, renames).length;
  // A retired table after a keyword, quoted or not, in either case.
  assert.equal(hits("SELECT id FROM workspaces WHERE id = $1"), 1);
  assert.equal(hits('DELETE FROM "policy_rules_v2" r'), 1);
  assert.equal(hits("insert into agent_profiles (agent_id) values ($1)"), 1);
  assert.equal(hits("LEFT JOIN public.workspaces w ON w.id = a.vault_id"), 1);
  // A retired column on a line of SQL.
  assert.equal(hits("WHERE a.workspace_id = $1 AND a.id = $2"), 1);
  assert.equal(
    hits("SELECT id FROM agents WHERE vault_id = $1\n  AND profile_id IS NULL"),
    1,
  );
  // Today's names.
  assert.equal(hits("SELECT id FROM vaults WHERE id = $1"), 0);
  assert.equal(hits("SELECT id FROM policy_rules WHERE vault_id = $1"), 0);
  // The same words in code, and in prose with no keyword before them.
  assert.equal(hits("let workspace_id = row.workspace_id;"), 0);
  assert.equal(hits("const workspaces = await listWorkspaces();"), 0);
  assert.equal(hits("// each of its workspaces holds cached entries"), 0);
  assert.equal(hits(" * The move from workspaces to vaults."), 0);
  assert.equal(hits("-- JOIN workspaces w ON w.id = a.workspace_id"), 0);
  // A name as a value: a catalog lookup, not a column.
  assert.equal(hits("AND column_name IN ('vault_id', 'workspace_id')"), 0);
  // A table the rename left alone, on the line or just above it.
  assert.equal(hits("SELECT user_id, workspace_id FROM api_keys"), 0);
  assert.equal(
    hits(
      "SELECT k.id FROM api_keys k\n  LEFT JOIN vaults w ON w.id = k.workspace_id",
    ),
    0,
  );
});

test("the check sees a dropped table, and leaves the rest alone", () => {
  const hits = (text) => droppedIn(text, dropped).length;
  // After a keyword, quoted or not, in either case.
  assert.equal(hits("SELECT user_id, workspace_id FROM api_keys"), 1);
  assert.equal(hits('DELETE FROM "api_keys" WHERE "user_id" = $1'), 1);
  assert.equal(hits("insert into api_keys (id, key) values ($1, $2)"), 1);
  assert.equal(hits("LEFT JOIN public.api_keys k ON k.user_id = u.id"), 1);
  assert.equal(hits('UPDATE "access_requests" SET "status" = $1'), 1);
  // The table every key is stored in today, and the one a session lives in.
  assert.equal(hits("SELECT id FROM managing_keys WHERE id = $1"), 0);
  assert.equal(hits("SELECT id FROM agent_sessions"), 0);
  assert.equal(hits("SELECT id FROM agent_session_requests"), 1);
  // The same word in code, as a value, and in a comment.
  assert.equal(hits('  api_keys: ["key"],'), 0);
  assert.equal(hits("AND c.relname LIKE 'api\\_keys%'"), 0);
  assert.equal(hits("WHERE table_name = 'api_keys'"), 0);
  assert.equal(hits("// A key was read FROM api_keys before the drop."), 0);
  assert.equal(hits("-- DELETE FROM api_keys"), 0);
});

test("every file listed as on purpose still needs its entry", () => {
  // A file can be missing from a copy of the repo, and that is fine. A
  // listed file that is here must still need its entry, or the entry is
  // stale.
  const stale = [...ON_PURPOSE.keys()].filter((file) => {
    if (!existsSync(join(ROOT, file))) return false;
    return (
      retiredIn(readFileSync(join(ROOT, file), "utf8"), renames).length === 0
    );
  });
  assert.deepEqual(stale, [], `no retired name left in: ${stale.join(", ")}`);
  const staleDropped = [...NAMES_A_DROPPED_TABLE.keys()].filter((file) => {
    if (!existsSync(join(ROOT, file))) return false;
    return (
      droppedIn(readFileSync(join(ROOT, file), "utf8"), dropped).length === 0
    );
  });
  assert.deepEqual(
    staleDropped,
    [],
    `no dropped table left in: ${staleDropped.join(", ")}`,
  );
  const staleServices = [...NAMES_A_SERVICES_RETIRED_NAME.keys()].filter(
    (file) => {
      if (!existsSync(join(ROOT, file))) return false;
      return (
        retiredIn(readFileSync(join(ROOT, file), "utf8"), servicesRetired)
          .length === 0
      );
    },
  );
  assert.deepEqual(
    staleServices,
    [],
    `no name the services migration retired left in: ${staleServices.join(", ")}`,
  );
});
