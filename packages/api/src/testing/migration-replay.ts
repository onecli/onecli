import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrationStatements } from "./migration-statements.js";

/**
 * The database as it was the moment before one migration, for a proof of
 * what that migration does to old rows.
 *
 * `prisma migrate deploy` has already applied the migration to the proof
 * database, so the tables it reads are gone there. `build` replays every
 * EARLIER migration, with the tool that ships them, into a schema of its
 * own. `onOldShape` then runs a piece of work there, inside a transaction
 * that is always rolled back: the work fills the schema with old rows,
 * runs the file that ships (`migrate`) and reads what it left. Nothing
 * reaches the tables the other proof suites use.
 *
 * It imports no database client: the suite passes its own, so this file
 * can be imported before `@onecli/db` is pointed at the proof database.
 */

/** A transaction, as far as this file uses one. */
export interface ReplayTx {
  $executeRawUnsafe: (query: string, ...values: unknown[]) => Promise<unknown>;
}

/** The client, as far as this file uses one (a PrismaClient fits). */
export interface ReplayDb<Tx extends ReplayTx> extends ReplayTx {
  $transaction: <T>(
    work: (tx: Tx) => Promise<T>,
    options?: { timeout?: number; maxWait?: number },
  ) => Promise<T>;
}

const DB_PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "../../../db");
const MIGRATIONS = join(DB_PACKAGE, "prisma/migrations");

class RolledBack extends Error {}

export interface MigrationReplay<Tx extends ReplayTx> {
  /**
   * Replays every migration before this one into the schema. Slow (it
   * runs the prisma CLI): call it from a `beforeAll` with a long timeout.
   */
  build: () => Promise<void>;
  /** Drops the schema and the folder the replay was read from. */
  drop: () => Promise<void>;
  /**
   * Runs `work` on the database as it was before the migration, and rolls
   * it back. Every unqualified name inside reads the replay's own schema,
   * never `public`.
   */
  onOldShape: (work: (tx: Tx) => Promise<void>) => Promise<void>;
  /**
   * Runs the files that ship, statement by statement: all of them, or the
   * first `files` of them.
   */
  migrate: (tx: Tx, files?: number) => Promise<void>;
}

/**
 * @param migration the migration's folder name, or the folder names of
 *   migrations that ship together, oldest first
 * @param schema a schema name no other suite uses
 */
export const migrationReplay = <Tx extends ReplayTx>(
  db: ReplayDb<Tx>,
  proofUrl: string,
  migration: string | readonly string[],
  schema: string,
): MigrationReplay<Tx> => {
  const names = typeof migration === "string" ? [migration] : migration;
  const first = names[0] ?? "";
  const shipped = names.map((name) =>
    migrationStatements(
      readFileSync(join(MIGRATIONS, name, "migration.sql"), "utf8"),
    ),
  );
  /** The copy of the earlier migrations: its folder, kept to remove it. */
  let folder = "";

  return {
    build: async () => {
      folder = mkdtempSync(join(tmpdir(), "onecli-migration-proof-"));
      mkdirSync(join(folder, "migrations"));
      for (const name of readdirSync(MIGRATIONS)) {
        if (name === "migration_lock.toml" || name < first) {
          cpSync(join(MIGRATIONS, name), join(folder, "migrations", name), {
            recursive: true,
          });
        }
      }
      // `migrate deploy` reads the migrations beside the schema file it is
      // given, and needs no model in it.
      writeFileSync(
        join(folder, "schema.prisma"),
        'datasource db {\n  provider = "postgresql"\n  url      = env("DATABASE_URL")\n}\n',
      );

      await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      const url = new URL(proofUrl);
      url.searchParams.set("schema", schema);
      execFileSync(
        join(DB_PACKAGE, "node_modules/.bin/prisma"),
        ["migrate", "deploy", "--schema", join(folder, "schema.prisma")],
        {
          cwd: DB_PACKAGE,
          env: { ...process.env, DATABASE_URL: url.toString() },
          encoding: "utf8",
          stdio: "pipe",
        },
      );
    },

    drop: async () => {
      await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      if (folder) rmSync(folder, { recursive: true, force: true });
    },

    onOldShape: async (work) => {
      try {
        await db.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schema}"`);
            await work(tx);
            throw new RolledBack();
          },
          { timeout: 60_000, maxWait: 20_000 },
        );
      } catch (error) {
        if (!(error instanceof RolledBack)) throw error;
      }
    },

    migrate: async (tx, files = shipped.length) => {
      for (const statement of shipped.slice(0, files).flat()) {
        await tx.$executeRawUnsafe(statement);
      }
    },
  };
};
