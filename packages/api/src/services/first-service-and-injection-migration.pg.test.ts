import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// `@onecli/db` connects where DATABASE_URL points when it loads, so the pin
// is hoisted.
vi.hoisted(() => {
  const proofUrl = process.env.POLICY_PROOF_DATABASE_URL;
  if (proofUrl) process.env.DATABASE_URL = proofUrl;
});

import { db, type Prisma } from "@onecli/db";
import { BETTER_AUTH_ID_PREFIX } from "../lib/better-auth-contract.js";
import { LEGACY_LOCAL_AUTH_ID } from "../lib/legacy-local-identity.js";
import { signupPlaceholder } from "../lib/signup-placeholder.js";
import { TEST_KEY_HOST } from "../lib/test-key.js";
import { migrationReplay } from "../testing/migration-replay.js";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * Proof for `20261225085544_first_service_and_injection`, on REAL
 * PostgreSQL, on the rows an upgrading database has: a person who already
 * connected a service, or whose calls already went out with one on, is
 * marked, so their next one does not count as their first. Everyone else
 * stays unmarked, and the Test key marks nobody.
 *
 * The suite works on the database as it was the moment before
 * (`testing/migration-replay.ts`): every earlier migration, replayed into a
 * schema of its own. Nothing reaches the tables the other proof suites use.
 */

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = "20261225085544_first_service_and_injection";
const SCHEMA = "first_service_and_injection_proof";

type Tx = Prisma.TransactionClient;

const { build, drop, onOldShape, migrate } = migrationReplay<Tx>(
  db,
  PROOF_URL ?? "",
  MIGRATION,
  SCHEMA,
);

const EARLY = "2026-11-01T00:00:00.000Z";
const LATER = "2026-11-20T00:00:00.000Z";
const USED = "2026-12-10T00:00:00.000Z";

const person = (id: string, signInId = `auth-${id}`): string =>
  `INSERT INTO "users" ("id", "email", "external_auth_id", "updated_at")
   VALUES ('${id}', '${id}@example.com', '${signInId}', now())`;

const vault = (id: string, madeBy: string): string =>
  `INSERT INTO "vaults" ("id", "organization_id", "created_by_user_id", "updated_at")
   VALUES ('${id}', 'org', '${madeBy}', now())`;

interface Row {
  id: string;
  /** Its vault. Left out: the organization's own. */
  vault?: string;
  at: string;
  usedAt?: string;
  deleted?: boolean;
}

const owner = (row: Row): string =>
  row.vault
    ? `'workspace', '${row.vault}', NULL`
    : `'organization', NULL, 'org'`;
const timeOrNull = (at: string | undefined): string =>
  at ? `'${at}'` : "NULL";

const key = (row: Row, host = "api.example.com"): string =>
  `INSERT INTO "secrets"
     ("id", "scope", "vault_id", "organization_id", "name", "type", "host_pattern",
      "created_at", "last_used_at", "deleted_at", "updated_at")
   VALUES ('${row.id}', ${owner(row)}, '${row.id}', 'generic', '${host}',
           '${row.at}', ${timeOrNull(row.usedAt)}, ${row.deleted ? "now()" : "NULL"}, now())`;

const app = (row: Row): string =>
  `INSERT INTO "app_connections"
     ("id", "scope", "vault_id", "organization_id", "provider",
      "connected_at", "last_used_at", "updated_at")
   VALUES ('${row.id}', ${owner(row)}, 'github', '${row.at}',
           ${timeOrNull(row.usedAt)}, now())`;

/** Who wrote a key's version. */
const wrote = (secret: string, version: number, by: string): string =>
  `INSERT INTO "service_versions"
     ("id", "organization_id", "secret_id", "version", "config", "created_by_user_id")
   VALUES ('${secret}-v${version}', 'org', '${secret}', ${version}, '{}', '${by}')`;

/** A session on a vault, started by a person or by an identity. */
const session = (
  id: string,
  on: string,
  by: { user: string } | { identity: string },
  usedAt?: string,
): string =>
  `INSERT INTO "agent_sessions"
     ("id", "organization_id", "vault_id", "name", "token_id", "secret_hash",
      "started_via", "started_by_user_id", "started_by_identity_id", "last_used_at")
   VALUES ('${id}', 'org', '${on}', '${id}', 'token-${id}', 'hash-${id}',
           ${"user" in by ? `'dashboard', '${by.user}', NULL` : `'identity', NULL, '${by.identity}'`},
           ${timeOrNull(usedAt)})`;

const ORG = `INSERT INTO "organizations" ("id", "name", "slug", "updated_at")
   VALUES ('org', 'org', 'org', now())`;

type Marks = Record<
  string,
  { service: string | null; injection: string | null }
>;

/** Runs the migration over `rows` and answers each person's two times. */
const marksAfter = async (rows: string[]): Promise<Marks> => {
  let marks: Marks = {};
  await onOldShape(async (tx) => {
    for (const statement of [ORG, ...rows]) {
      await tx.$executeRawUnsafe(statement);
    }
    await migrate(tx);
    const people = await tx.$queryRawUnsafe<
      { id: string; service: Date | null; injection: Date | null }[]
    >(
      `SELECT "id", "first_service_at" AS "service", "first_injection_at" AS "injection"
         FROM "users" ORDER BY "id"`,
    );
    marks = Object.fromEntries(
      people.map((row) => [
        row.id,
        {
          service: row.service?.toISOString() ?? null,
          injection: row.injection?.toISOString() ?? null,
        },
      ]),
    );
  });
  return marks;
};

const NEITHER = { service: null, injection: null };

describe.skipIf(!PROOF_URL)(
  "first_service_and_injection migration (real PostgreSQL)",
  () => {
    beforeAll(build, 180_000);
    afterAll(drop);

    it("marks who connected and who used, at the earliest time it knows", async () => {
      expect(
        await marksAfter([
          person("active"),
          vault("v-active", "active"),
          app({ id: "a1", vault: "v-active", at: LATER, usedAt: USED }),
          key({ id: "k1", vault: "v-active", at: EARLY }),
          person("connected"),
          vault("v-connected", "connected"),
          app({ id: "a2", vault: "v-connected", at: LATER }),
          person("deleted"),
          vault("v-deleted", "deleted"),
          key({ id: "k2", vault: "v-deleted", at: EARLY, deleted: true }),
          person("new"),
          vault("v-new", "new"),
        ]),
      ).toEqual({
        active: { service: EARLY, injection: USED },
        connected: { service: LATER, injection: null },
        deleted: { service: EARLY, injection: null },
        new: NEITHER,
      });
    });

    it("leaves self-hosted and unclaimed accounts unmarked on upgrade", async () => {
      const accounts = {
        local: `${BETTER_AUTH_ID_PREFIX}person`,
        legacy: LEGACY_LOCAL_AUTH_ID,
        unclaimed: signupPlaceholder("pending").externalAuthId,
      };
      const rows = Object.entries(accounts).flatMap(([id, signInId]) => [
        person(id, signInId),
        vault(`v-${id}`, id),
        key({ id: `k-${id}`, vault: `v-${id}`, at: EARLY, usedAt: USED }),
      ]);
      expect(await marksAfter(rows)).toEqual({
        local: NEITHER,
        legacy: NEITHER,
        unclaimed: NEITHER,
      });
    });

    it.each([TEST_KEY_HOST, ` ${TEST_KEY_HOST.toUpperCase()}:443 `])(
      "marks nobody for the Test key on %s, however much it was used",
      async (host) => {
        expect(
          await marksAfter([
            person("tester"),
            vault("v-tester", "tester"),
            key(
              { id: "test", vault: "v-tester", at: EARLY, usedAt: USED },
              host,
            ),
            wrote("test", 1, "tester"),
            session("s1", "v-tester", { user: "tester" }, USED),
            person("shared"),
            vault("v-shared", "shared"),
            key({ id: "org-test", at: EARLY, usedAt: USED }, host),
            `INSERT INTO "service_vault_links"
             ("id", "organization_id", "service_scope", "secret_id", "vault_id")
           VALUES ('link', 'org', 'organization', 'org-test', 'v-shared')`,
          ]),
        ).toEqual({ tester: NEITHER, shared: NEITHER });
      },
    );

    it("gives a key to who wrote it first, not to who made the vault or replaced its value", async () => {
      expect(
        await marksAfter([
          person("maker"),
          person("mate"),
          person("replacer"),
          vault("v", "maker"),
          key({ id: "k", vault: "v", at: EARLY }),
          wrote("k", 1, "mate"),
          wrote("k", 2, "replacer"),
        ]),
      ).toEqual({
        maker: NEITHER,
        mate: { service: EARLY, injection: null },
        replacer: NEITHER,
      });
    });

    it("marks whoever stands behind a used session: a person, a device's person, a machine's maker", async () => {
      expect(
        await marksAfter([
          person("maker"),
          person("mate"),
          person("device-owner"),
          person("machine-maker"),
          person("idle"),
          vault("v", "maker"),
          app({ id: "a", vault: "v", at: EARLY, usedAt: USED }),
          `INSERT INTO "identities" ("id", "organization_id", "user_id", "name")
             VALUES ('device', 'org', 'device-owner', 'device')`,
          `INSERT INTO "identities" ("id", "organization_id", "vault_id", "created_by_user_id", "name")
             VALUES ('machine', 'org', 'v', 'machine-maker', 'machine')`,
          session("s-person", "v", { user: "mate" }, USED),
          session("s-device", "v", { identity: "device" }, USED),
          session("s-machine", "v", { identity: "machine" }, USED),
          session("s-idle", "v", { user: "idle" }),
        ]),
      ).toEqual({
        maker: { service: EARLY, injection: USED },
        mate: { service: null, injection: USED },
        "device-owner": { service: null, injection: USED },
        "machine-maker": { service: null, injection: USED },
        idle: NEITHER,
      });
    });

    it("reads the organization's own services through the vaults they are linked to", async () => {
      expect(
        await marksAfter([
          person("admin"),
          person("linked"),
          person("unlinked"),
          vault("v-linked", "linked"),
          vault("v-unlinked", "unlinked"),
          key({ id: "shared", at: EARLY, usedAt: USED }),
          wrote("shared", 1, "admin"),
          `INSERT INTO "service_vault_links"
             ("id", "organization_id", "service_scope", "secret_id", "vault_id")
           VALUES ('link', 'org', 'organization', 'shared', 'v-linked')`,
        ]),
      ).toEqual({
        admin: { service: EARLY, injection: null },
        linked: { service: null, injection: USED },
        unlinked: NEITHER,
      });
    });
  },
);
