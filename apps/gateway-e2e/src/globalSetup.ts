import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PrismaClient } from "@prisma/client";
import type { TestProject } from "vitest/node";

import { closeAdminClient } from "./db.js";
import { e2eConfig } from "./env.js";
import { lookupRetries } from "./lookup-retry.js";

declare module "vitest" {
  export interface ProvidedContext {
    /** The file each worker adds a line to when it retries a proxy request. */
    lookupRetryLog: string;
  }
}

/**
 * Give every worker one file to record its retries in, and return the
 * function that prints the count when the run ends. Printed also when it is
 * zero, so a run's output always says how often the resolver was too slow.
 *
 * This setup runs once per project, all in the one main process. The first
 * call creates the file and owns the report. Later calls hand the same file
 * to their project, so the run prints one count, not one per project.
 */
const RETRY_LOG_ENV = "ONECLI_E2E_LOOKUP_RETRY_LOG";

const trackLookupRetries = (project: TestProject): (() => void) => {
  const shared = process.env[RETRY_LOG_ENV];
  if (shared !== undefined && shared !== "") {
    project.provide("lookupRetryLog", shared);
    return () => undefined;
  }
  const dir = mkdtempSync(join(tmpdir(), "onecli-e2e-retries-"));
  const log = join(dir, "retries.log");
  process.env[RETRY_LOG_ENV] = log;
  project.provide("lookupRetryLog", log);
  return () => {
    const hosts = lookupRetries(log);
    const detail = hosts.length > 0 ? ` (${hosts.join(", ")})` : "";
    console.log(
      `[e2e] proxy requests retried after a name lookup timeout: ${String(hosts.length)}${detail}`,
    );
    delete process.env[RETRY_LOG_ENV];
    rmSync(dir, { recursive: true, force: true });
  };
};

/**
 * Prepare the template database every test clones.
 *
 * Migrating it is CI's job (and the README's, locally) because that needs the
 * Prisma CLI. What happens here is verification and freezing:
 *
 *  - verify the schema is actually present, so an unmigrated template fails once
 *    with a usable message instead of failing every test confusingly;
 *  - freeze it with `ALLOW_CONNECTIONS false`, the same trick `template0` uses,
 *    so no stray session can block `CREATE DATABASE … TEMPLATE …` and no test can
 *    mutate the source of truth.
 */

const allowConnections = async (
  admin: PrismaClient,
  templateDb: string,
  allowed: boolean,
): Promise<void> => {
  await admin.$executeRawUnsafe(
    `ALTER DATABASE "${templateDb}" WITH ALLOW_CONNECTIONS ${allowed ? "true" : "false"}`,
  );
};

export default async function setup(
  project: TestProject,
): Promise<() => Promise<void>> {
  const reportLookupRetries = trackLookupRetries(project);

  const config = e2eConfig();
  // `null` means a local run without infrastructure; every scenario skips and
  // there is nothing to prepare. In CI `e2eConfig()` throws instead.
  if (config === null) {
    return async () => {
      reportLookupRetries();
    };
  }

  const admin = new PrismaClient({ datasourceUrl: config.adminDatabaseUrl });

  // Drop databases stranded by a previous run that was killed mid-test. Safe
  // here because it happens before any test creates one; doing it at teardown
  // would race a concurrently running suite.
  const stale = await admin.$queryRawUnsafe<Array<{ datname: string }>>(
    `SELECT datname FROM pg_database WHERE datname LIKE 'e2e\\_%'`,
  );
  for (const { datname } of stale) {
    await admin
      .$executeRawUnsafe(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`)
      .catch(() => undefined);
  }
  if (stale.length > 0) {
    console.warn(
      `swept ${String(stale.length)} database(s) left by an earlier run`,
    );
  }

  // Open it just long enough to look, then close it again.
  await allowConnections(admin, config.templateDb, true);

  const templateUrl = new URL(config.adminDatabaseUrl);
  templateUrl.pathname = `/${config.templateDb}`;
  const template = new PrismaClient({ datasourceUrl: templateUrl.toString() });

  try {
    const rows = await template.$queryRawUnsafe<
      Array<{ present: string | null }>
    >(`SELECT to_regclass('public.vaults')::text AS present`);
    if (rows[0]?.present == null) {
      throw new Error(
        `the template database "${config.templateDb}" exists but has no schema. Migrate it:\n` +
          `  DATABASE_URL=${templateUrl.toString()} pnpm --filter @onecli/db exec prisma migrate deploy`,
      );
    }
  } finally {
    await template.$disconnect();
  }

  await allowConnections(admin, config.templateDb, false);
  await admin.$disconnect();

  return async () => {
    reportLookupRetries();
    await closeAdminClient();
  };
}
