import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATE_SH = fileURLToPath(
  new URL("../docker/migrate.sh", import.meta.url),
);

// A stand-in for the prisma CLI: appends every invocation to STUB_LOG and
// exits per STUB_MODE, so the tests can assert exactly which subcommands the
// script ran — and, critically, which it did NOT run.
const STUB_SOURCE = `
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2).join(" ");
let line = args;
if (process.env.STUB_ECHO_URL) line += " url=" + process.env.DATABASE_URL;
appendFileSync(process.env.STUB_LOG, line + "\\n");
const mode = process.env.STUB_MODE;
if (args.includes("migrate resolve")) process.exit(0);
if (mode === "p3005") {
  const deploys = readFileSync(process.env.STUB_LOG, "utf8")
    .split("\\n")
    .filter((l) => l.includes("migrate deploy")).length;
  if (deploys <= 1) {
    console.error("Error: P3005\\n\\nThe database schema is not empty.");
    process.exit(1);
  }
  process.exit(0);
}
if (mode === "p3009") {
  console.error(
    "Error: P3009\\n\\nmigrate found failed migrations in the target database.",
  );
  process.exit(1);
}
if (mode === "refused") {
  console.error(
    "Error: P3018\\n\\nA migration failed to apply.\\n\\n" +
      "Migration name: 20261207194257_services_agent_sessions\\n\\n" +
      "Database error:\\nERROR: services_agent_sessions: 2 vault(s) have no " +
      "access profile, so this database was never moved to the 3.0 vault " +
      "model. Nothing was changed. Install the release before this one, " +
      "run its vault move, then upgrade again.",
  );
  process.exit(1);
}
if (mode === "busy" || mode === "busy-other") {
  // What Prisma prints when a statement gives up waiting for a lock: the
  // database's own code, 55P03 (lock_not_available).
  const name =
    mode === "busy"
      ? "20261207194257_services_agent_sessions"
      : "20261201134500_rename_tables_v3";
  console.error(
    "Error: P3018\\n\\nA migration failed to apply. New migrations cannot " +
      "be applied before the error is recovered from.\\n\\n" +
      "Migration name: " + name + "\\n\\n" +
      "Database error code: 55P03\\n\\n" +
      "Database error:\\nERROR: canceling statement due to lock timeout",
  );
  process.exit(1);
}
if (mode === "deadlock" || mode === "deadlock-other") {
  // What Prisma prints when the database picks the migration as the victim
  // of a deadlock: the database's own code, 40P01 (deadlock_detected).
  const name =
    mode === "deadlock"
      ? "20261207194257_services_agent_sessions"
      : "20261201134500_rename_tables_v3";
  console.error(
    "Error: P3018\\n\\nA migration failed to apply. New migrations cannot " +
      "be applied before the error is recovered from.\\n\\n" +
      "Migration name: " + name + "\\n\\n" +
      "Database error code: 40P01\\n\\n" +
      "Database error:\\nERROR: deadlock detected\\n" +
      "DETAIL: Process 412 waits for AccessExclusiveLock on relation 16402 " +
      "of database 16384; blocked by process 398.",
  );
  process.exit(1);
}
if (mode === "broken") {
  // THIS migration, stopped by something that is neither a lock timeout nor
  // a deadlock: the database's code for "relation already exists" (42P07).
  console.error(
    "Error: P3018\\n\\nA migration failed to apply. New migrations cannot " +
      "be applied before the error is recovered from.\\n\\n" +
      "Migration name: 20261207194257_services_agent_sessions\\n\\n" +
      "Database error code: 42P07\\n\\n" +
      'Database error:\\nERROR: relation "agent_sessions" already exists',
  );
  process.exit(1);
}
process.exit(0);
`;

const run = (mode, extraEnv = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "migrate-sh-test-"));
  const stub = join(dir, "stub-prisma.mjs");
  const log = join(dir, "calls.log");
  writeFileSync(stub, STUB_SOURCE);
  writeFileSync(log, "");
  const result = spawnSync("sh", [MIGRATE_SH], {
    encoding: "utf8",
    // The shell of this env is deliberately minimal — only PATH leaks in, so
    // a developer's DATABASE_URL/DB_* exports can't skew the assertions.
    env: {
      PATH: process.env.PATH,
      PRISMA_CMD: `node ${stub}`,
      PRISMA_SCHEMA: join(dir, "schema.prisma"),
      STUB_LOG: log,
      STUB_MODE: mode,
      ...extraEnv,
    },
  });
  return {
    result,
    calls: readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
  };
};

const DB_URL = "postgresql://user:pw@localhost:5432/onecli";

test("success: one migrate deploy, no resolve", () => {
  const { result, calls } = run("success", { DATABASE_URL: DB_URL });
  assert.equal(result.status, 0);
  assert.equal(calls.filter((c) => c.includes("migrate deploy")).length, 1);
  assert.equal(calls.filter((c) => c.includes("migrate resolve")).length, 0);
  assert.match(result.stdout, /Database migrations applied/);
});

test("P3005 (no migration history): baselines 0_init then deploys again", () => {
  const { result, calls } = run("p3005", { DATABASE_URL: DB_URL });
  assert.equal(result.status, 0);
  assert.deepEqual(
    calls.map((c) => (c.includes("resolve") ? "resolve" : "deploy")),
    ["deploy", "resolve", "deploy"],
  );
  assert.match(calls[1], /migrate resolve --applied 0_init/);
});

test("P3009 (failed migration row): fails WITHOUT attempting resolve", () => {
  const { result, calls } = run("p3009", { DATABASE_URL: DB_URL });
  assert.notEqual(result.status, 0);
  // The mutation test for the P3005 gate: the ungated legacy fallback would
  // run `migrate resolve --applied 0_init` here and this assertion would fail.
  assert.equal(calls.filter((c) => c.includes("migrate resolve")).length, 0);
  assert.match(result.stderr, /not attempting automatic repair/);
  assert.match(result.stderr, /logs migrations/);
});

test("the guard's refusal: clears its own failed mark, deploys nothing more, and still fails", () => {
  const { result, calls } = run("refused", { DATABASE_URL: DB_URL });
  assert.notEqual(result.status, 0);
  assert.deepEqual(
    calls.map((c) => (c.includes("resolve") ? "resolve" : "deploy")),
    ["deploy", "resolve"],
  );
  assert.match(
    calls[1],
    /migrate resolve --rolled-back 20261207194257_services_agent_sessions /,
  );
  // The guard's own words reach the person, and so does what was done.
  assert.match(result.stdout, /vault\(s\) have no access profile/);
  // Only the step that refused changed nothing: the migrations before it
  // in the same run stay applied, so the whole database is not claimed.
  assert.match(result.stderr, /The services step changed\s+nothing/);
  assert.doesNotMatch(result.stderr, /Nothing was changed/);
  assert.match(result.stderr, /failed mark is cleared/);
  assert.doesNotMatch(result.stderr, /not attempting automatic repair/);
});

test("a busy database (lock timeout): clears the failed mark, says to run again, and still fails", () => {
  const { result, calls } = run("busy", { DATABASE_URL: DB_URL });
  assert.equal(result.status, 1);
  assert.deepEqual(
    calls.map((c) => (c.includes("resolve") ? "resolve" : "deploy")),
    ["deploy", "resolve"],
  );
  assert.match(
    calls[1],
    /migrate resolve --rolled-back 20261207194257_services_agent_sessions /,
  );
  assert.match(result.stderr, /The database was busy/);
  assert.match(result.stderr, /It changed nothing/);
  assert.doesNotMatch(result.stderr, /Nothing was changed/);
  assert.match(result.stderr, /Run it again/);
  assert.doesNotMatch(result.stderr, /not attempting automatic repair/);
  assert.doesNotMatch(result.stderr, /cannot be upgraded yet/);
});

test("a lock timeout in any other migration: no resolve, as any failed migration", () => {
  const { result, calls } = run("busy-other", { DATABASE_URL: DB_URL });
  assert.equal(result.status, 1);
  assert.equal(calls.filter((c) => c.includes("migrate resolve")).length, 0);
  assert.match(result.stderr, /not attempting automatic repair/);
});

test("a deadlock that stops the migration: clears the failed mark, says to run again, and still fails", () => {
  const { result, calls } = run("deadlock", { DATABASE_URL: DB_URL });
  assert.equal(result.status, 1);
  assert.deepEqual(
    calls.map((c) => (c.includes("resolve") ? "resolve" : "deploy")),
    ["deploy", "resolve"],
  );
  assert.match(
    calls[1],
    /migrate resolve --rolled-back 20261207194257_services_agent_sessions /,
  );
  assert.match(result.stderr, /met another request in the database/);
  assert.match(result.stderr, /It changed nothing/);
  assert.doesNotMatch(result.stderr, /Nothing was changed/);
  assert.match(result.stderr, /It is safe to run it again/);
  assert.doesNotMatch(result.stderr, /The database was busy/);
  assert.doesNotMatch(result.stderr, /not attempting automatic repair/);
  assert.doesNotMatch(result.stderr, /cannot be upgraded yet/);
});

test("a deadlock in any other migration: no resolve, as any failed migration", () => {
  const { result, calls } = run("deadlock-other", { DATABASE_URL: DB_URL });
  assert.equal(result.status, 1);
  assert.equal(calls.filter((c) => c.includes("migrate resolve")).length, 0);
  assert.match(result.stderr, /not attempting automatic repair/);
});

test("this migration, any other database error: no resolve, the failed mark stays for a person", () => {
  // The two arms above clear the mark for one code each (55P03,
  // 40P01). With the code dropped from either pattern, or any code taken,
  // this failure would be cleared and called safe to run again.
  const { result, calls } = run("broken", { DATABASE_URL: DB_URL });
  assert.equal(result.status, 1);
  assert.deepEqual(
    calls.map((c) => (c.includes("resolve") ? "resolve" : "deploy")),
    ["deploy"],
  );
  assert.match(result.stderr, /not attempting automatic repair/);
  assert.doesNotMatch(result.stderr, /The database was busy/);
  assert.doesNotMatch(result.stderr, /It is safe to run it again/);
  assert.doesNotMatch(result.stderr, /failed mark is cleared/);
});

test("the guard's words name the migration the script clears", () => {
  const name = /GUARDED_MIGRATION="([^"]+)"/.exec(
    readFileSync(MIGRATE_SH, "utf8"),
  )?.[1];
  assert.ok(name, "migrate.sh names the guarded migration");
  const sql = readFileSync(
    fileURLToPath(
      new URL(
        `../packages/db/prisma/migrations/${name}/migration.sql`,
        import.meta.url,
      ),
    ),
    "utf8",
  );
  const raises = sql
    .split("\n")
    .filter((line) => line.includes("RAISE EXCEPTION"));
  assert.ok(raises.length > 0, "the migration has a guard");
  for (const raise of raises) {
    // What migrate.sh matches on, and the command for someone who runs
    // prisma without this script.
    assert.match(raise, /'services_agent_sessions: /);
    assert.match(raise, /Nothing was changed\./);
    assert.ok(
      raise.includes(`prisma migrate resolve --rolled-back ${name}`),
      raise,
    );
  }
});

test("assembles DATABASE_URL from DB_* parts with a URL-encoded password", () => {
  const { result, calls } = run("success", {
    STUB_ECHO_URL: "1",
    DB_HOST: "db.internal",
    DB_PORT: "5433",
    DB_NAME: "onecli",
    DB_USERNAME: "app",
    DB_PASSWORD: "p@ss w:rd/#",
  });
  assert.equal(result.status, 0);
  assert.match(
    calls[0],
    /url=postgresql:\/\/app:p%40ss%20w%3Ard%2F%23@db\.internal:5433\/onecli$/,
  );
});

test("a preset DATABASE_URL wins over DB_* parts", () => {
  const { result, calls } = run("success", {
    STUB_ECHO_URL: "1",
    DATABASE_URL: DB_URL,
    DB_HOST: "ignored.internal",
    DB_USERNAME: "ignored",
    DB_PASSWORD: "ignored",
  });
  assert.equal(result.status, 0);
  assert.match(
    calls[0],
    new RegExp(`url=${DB_URL.replace(/[/@:]/g, "\\$&")}$`),
  );
});
