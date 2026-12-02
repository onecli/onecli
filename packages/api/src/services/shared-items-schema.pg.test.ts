import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * The shared items' schema, on REAL
 * PostgreSQL: the table `item_vault_links` and the personal vault's owner
 * column on `vaults`.
 *
 * No code writes either one yet. What is proven here is what the database
 * itself refuses, whoever writes: a link across two organizations, a link
 * to a vault's own item, a second personal vault for one person. Every
 * refusal is matched by the NAME of the rule that must cause it, and every
 * refused row has its own id, so a clash on a primary key cannot pass for
 * the rule under test.
 *
 * The CHECKs and the partial unique indexes are hand-written SQL that the
 * schema file cannot say, and that Prisma's drift check cannot see. The
 * last block pins them by name and definition.
 */

const PROOF_URL = proofDatabaseUrl();

type DbModule = typeof import("@onecli/db");
type Db = DbModule["db"];
let db: Db;

const P = "sv1-";
const ORG = `${P}org`;
const OTHER = `${P}org-2`;
const ORGS = [ORG, OTHER];
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const OTHER_VAULT = `${P}other-vault`;
const PERSON = `${P}person`;
const PERSON_2 = `${P}person-2`;
const PEOPLE = [PERSON, PERSON_2];
/** An organization's secret, and a second one. */
const ITEM = `${P}item`;
const ITEM_2 = `${P}item-2`;
/** The other organization's secret. */
const OTHER_ITEM = `${P}other-item`;
/** A vault's own secret. */
const OWN_ITEM = `${P}own-item`;
/** An organization's app connection. */
const CONN = `${P}conn`;
const OTHER_CONN = `${P}other-conn`;

/** Carries what a transaction that always rolls back saw. */
class Rollback extends Error {
  constructor(readonly seen: string) {
    super("rollback");
  }
}

const reset = async () => {
  await db.itemVaultLink.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.appConnection.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { startsWith: P } } });
  await db.user.deleteMany({ where: { id: { in: PEOPLE } } });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
};

/** The write must fail, and the database must name this rule as the cause. */
const refusedBy = async (rule: string, write: Promise<unknown>) => {
  const error = await write.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error, `expected a refusal by ${rule}`).not.toBeNull();
  expect(String(error)).toContain(rule);
};

/**
 * The write must fail on a unique index over exactly these columns.
 * PostgreSQL's message for a duplicate names the columns, and the driver
 * drops the index's name, so the columns are matched: `Key (id)=` (a clash
 * of primary keys) does not pass. The last block of this file ties each
 * index name to its columns.
 */
const refusedAsDuplicate = async (columns: string, write: Promise<unknown>) => {
  const error = await write.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error, `expected a duplicate on (${columns})`).not.toBeNull();
  expect(String(error)).toContain("23505");
  expect(String(error)).toContain(`Key (${columns})=`);
};

interface LinkRow {
  id: string;
  org: string;
  secret?: string;
  conn?: string;
  vault?: string;
  scope?: string;
  by?: string;
}

/**
 * One link row, written as SQL so a refusal carries PostgreSQL's own
 * message with the rule's name in it.
 */
const link = (row: LinkRow, on: Pick<Db, "$executeRaw"> = db) =>
  on.$executeRaw`
    INSERT INTO item_vault_links
      (id, organization_id, item_scope, secret_id, app_connection_id,
       vault_id, created_by_user_id)
    VALUES
      (${`${P}${row.id}`}, ${row.org}, ${row.scope ?? "organization"},
       ${row.secret ?? null}, ${row.conn ?? null}, ${row.vault ?? null},
       ${row.by ?? null})`;

const links = async () =>
  (
    await db.itemVaultLink.findMany({
      where: { organizationId: { in: ORGS } },
      select: { id: true },
      orderBy: { id: "asc" },
    })
  ).map((row) => row.id.slice(P.length));

describe.skipIf(!PROOF_URL)(
  "the shared items' schema (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      ({ db } = await import("@onecli/db"));
    });

    afterAll(async () => {
      await reset();
      await db.$disconnect();
    });

    beforeEach(async () => {
      await reset();
      for (const id of ORGS) {
        await db.organization.create({ data: { id, name: id, slug: id } });
      }
      for (const id of PEOPLE) {
        await db.user.create({
          data: {
            id,
            email: `${id}@example.com`,
            externalAuthId: `${id}-auth`,
          },
        });
      }
      for (const [id, organizationId] of [
        [VAULT, ORG],
        [VAULT_2, ORG],
        [OTHER_VAULT, OTHER],
      ] as const) {
        await db.workspace.create({ data: { id, name: id, organizationId } });
      }
      const secret = (id: string, owner: object) =>
        db.secret.create({
          data: {
            id,
            name: id,
            type: "generic",
            encryptedValue: "not-a-real-value",
            hostPattern: "api.example.com",
            ...owner,
          },
        });
      await secret(ITEM, { scope: "organization", organizationId: ORG });
      await secret(ITEM_2, { scope: "organization", organizationId: ORG });
      await secret(OTHER_ITEM, {
        scope: "organization",
        organizationId: OTHER,
      });
      await secret(OWN_ITEM, { scope: "workspace", workspaceId: VAULT });
      for (const [id, organizationId] of [
        [CONN, ORG],
        [OTHER_CONN, OTHER],
      ] as const) {
        await db.appConnection.create({
          data: {
            id,
            scope: "organization",
            organizationId,
            provider: "github",
          },
        });
      }
    });

    describe("item_vault_links", () => {
      it("accepts a link to a vault, a link to every vault, and a connection's link", async () => {
        await link({
          id: "a",
          org: ORG,
          secret: ITEM,
          vault: VAULT,
          by: PERSON,
        });
        await link({ id: "b", org: ORG, secret: ITEM_2 });
        await link({ id: "c", org: ORG, conn: CONN, vault: VAULT_2 });
        expect(await links()).toEqual(["a", "b", "c"]);
      });

      it("refuses a link to another organization's vault", async () => {
        await refusedBy(
          "item_vault_links_vault_in_org_fkey",
          link({ id: "x", org: ORG, secret: ITEM, vault: OTHER_VAULT }),
        );
        await refusedBy(
          "item_vault_links_vault_in_org_fkey",
          link({ id: "y", org: ORG, conn: CONN, vault: OTHER_VAULT }),
        );
        expect(await links()).toEqual([]);
      });

      it("refuses a link to another organization's item", async () => {
        // The row says ORG and names ORG's vault. Only the item is foreign.
        await refusedBy(
          "item_vault_links_secret_in_org_fkey",
          link({ id: "x", org: ORG, secret: OTHER_ITEM, vault: VAULT }),
        );
        await refusedBy(
          "item_vault_links_app_connection_in_org_fkey",
          link({ id: "y", org: ORG, conn: OTHER_CONN, vault: VAULT }),
        );
        // And the row cannot take the item's organization to reach the vault.
        await refusedBy(
          "item_vault_links_vault_in_org_fkey",
          link({ id: "z", org: OTHER, secret: OTHER_ITEM, vault: VAULT }),
        );
        expect(await links()).toEqual([]);
      });

      it("refuses a link whose organization does not exist", async () => {
        await refusedBy(
          "item_vault_links_organization_id_fkey",
          link({ id: "x", org: `${P}no-such-org`, secret: ITEM }),
        );
      });

      it("refuses a vault's own item, even one that carries an organization id", async () => {
        // The scope column allows no check today, so a vault's own item can
        // hold an organization id. The scope is part of the key, so it still
        // never matches.
        const odd = `${P}odd-item`;
        await db.secret.create({
          data: {
            id: odd,
            name: odd,
            type: "generic",
            encryptedValue: "not-a-real-value",
            hostPattern: "api.example.com",
            scope: "workspace",
            workspaceId: VAULT,
            organizationId: ORG,
          },
        });
        await refusedBy(
          "item_vault_links_secret_in_org_fkey",
          link({ id: "x", org: ORG, secret: OWN_ITEM, vault: VAULT_2 }),
        );
        await refusedBy(
          "item_vault_links_secret_in_org_fkey",
          link({ id: "y", org: ORG, secret: odd, vault: VAULT_2 }),
        );
        // Saying the row's scope is the vault's would match the key. The
        // CHECK refuses that.
        await refusedBy(
          "item_vault_links_item_scope_check",
          link({
            id: "z",
            org: ORG,
            secret: odd,
            vault: VAULT_2,
            scope: "workspace",
          }),
        );
        expect(await links()).toEqual([]);
      });

      it("refuses a link with no item, and one with two", async () => {
        await refusedBy(
          "item_vault_links_one_item_check",
          link({ id: "x", org: ORG, vault: VAULT }),
        );
        await refusedBy(
          "item_vault_links_one_item_check",
          link({ id: "y", org: ORG, secret: ITEM, conn: CONN, vault: VAULT }),
        );
      });

      it("keeps one row per item and vault, and one all-vaults row per item", async () => {
        await link({ id: "a", org: ORG, secret: ITEM, vault: VAULT });
        await link({ id: "b", org: ORG, secret: ITEM });
        await link({ id: "c", org: ORG, conn: CONN, vault: VAULT });
        await link({ id: "d", org: ORG, conn: CONN });

        await refusedAsDuplicate(
          "secret_id, vault_id",
          link({ id: "x", org: ORG, secret: ITEM, vault: VAULT }),
        );
        await refusedAsDuplicate(
          "secret_id",
          link({ id: "y", org: ORG, secret: ITEM }),
        );
        await refusedAsDuplicate(
          "app_connection_id, vault_id",
          link({ id: "z", org: ORG, conn: CONN, vault: VAULT }),
        );
        await refusedAsDuplicate(
          "app_connection_id",
          link({ id: "w", org: ORG, conn: CONN }),
        );

        // The same item in a second vault, and a second item in the same
        // vault, are different facts.
        await link({ id: "e", org: ORG, secret: ITEM, vault: VAULT_2 });
        await link({ id: "f", org: ORG, secret: ITEM_2, vault: VAULT });
        expect(await links()).toEqual(["a", "b", "c", "d", "e", "f"]);
      });

      it("a vault's row and the all-vaults row are two facts: removing one leaves the other", async () => {
        await link({ id: "named", org: ORG, secret: ITEM, vault: VAULT });
        await link({ id: "all", org: ORG, secret: ITEM });
        await db.itemVaultLink.delete({ where: { id: `${P}all` } });
        expect(await links()).toEqual(["named"]);
      });

      it("a linked item cannot leave the organization scope or its organization", async () => {
        await link({ id: "a", org: ORG, secret: ITEM, vault: VAULT });
        await link({ id: "b", org: ORG, conn: CONN });

        await refusedBy(
          "item_vault_links_secret_in_org_fkey",
          db.$executeRaw`UPDATE secrets SET scope = 'workspace', vault_id = ${VAULT} WHERE id = ${ITEM}`,
        );
        await refusedBy(
          "item_vault_links_secret_in_org_fkey",
          db.$executeRaw`UPDATE secrets SET organization_id = ${OTHER} WHERE id = ${ITEM}`,
        );
        await refusedBy(
          "item_vault_links_app_connection_in_org_fkey",
          db.$executeRaw`UPDATE app_connections SET scope = 'workspace', vault_id = ${VAULT} WHERE id = ${CONN}`,
        );
        await refusedBy(
          "item_vault_links_vault_in_org_fkey",
          db.$executeRaw`UPDATE vaults SET organization_id = ${OTHER} WHERE id = ${VAULT}`,
        );

        // The control: the same change on an item with no link goes through,
        // so the refusals above come from the link.
        await db.$executeRaw`UPDATE secrets SET scope = 'workspace', vault_id = ${VAULT} WHERE id = ${ITEM_2}`;
        expect(
          (await db.secret.findUniqueOrThrow({ where: { id: ITEM_2 } })).scope,
        ).toBe("workspace");
        // And with its link removed, the first item can change too.
        await db.itemVaultLink.delete({ where: { id: `${P}a` } });
        await db.$executeRaw`UPDATE secrets SET scope = 'workspace', vault_id = ${VAULT} WHERE id = ${ITEM}`;
      });

      it("deleting an item, a vault or the person who shared removes or keeps the right rows", async () => {
        await link({
          id: "a",
          org: ORG,
          secret: ITEM,
          vault: VAULT,
          by: PERSON,
        });
        await link({ id: "b", org: ORG, secret: ITEM, vault: VAULT_2 });
        await link({ id: "c", org: ORG, secret: ITEM_2, vault: VAULT_2 });
        await link({ id: "d", org: ORG, conn: CONN });

        // The person: the row stays, without them.
        await db.user.delete({ where: { id: PERSON } });
        expect(
          await db.itemVaultLink.findUniqueOrThrow({
            where: { id: `${P}a` },
            select: { createdByUserId: true },
          }),
        ).toEqual({ createdByUserId: null });
        expect(await links()).toEqual(["a", "b", "c", "d"]);

        // A vault: only its rows go.
        await db.workspace.delete({ where: { id: VAULT_2 } });
        expect(await links()).toEqual(["a", "d"]);

        // An item: only its rows go.
        await db.secret.delete({ where: { id: ITEM } });
        expect(await links()).toEqual(["d"]);
        await db.appConnection.delete({ where: { id: CONN } });
        expect(await links()).toEqual([]);
      });

      /**
       * Deleting an organization clears `organization_id` on its items (their
       * key is ON DELETE SET NULL). A link row holds that same value in a NOT
       * NULL column, as part of its key to the item. The link's own key to the
       * organization removes the row in the same statement, before the key to
       * the item is checked.
       */
      const deleteOrganization = async (on: Pick<Db, "$executeRaw">) => {
        await on.$executeRaw`DELETE FROM vaults WHERE organization_id = ${OTHER}`;
        await on.$executeRaw`DELETE FROM organizations WHERE id = ${OTHER}`;
      };

      it("deleting an organization that has links removes them and keeps the other organization's", async () => {
        await link({ id: "mine", org: ORG, secret: ITEM, vault: VAULT });
        await link({ id: "o1", org: OTHER, secret: OTHER_ITEM });
        await link({
          id: "o2",
          org: OTHER,
          conn: OTHER_CONN,
          vault: OTHER_VAULT,
        });

        await deleteOrganization(db);

        expect(await db.organization.count({ where: { id: OTHER } })).toBe(0);
        expect(await links()).toEqual(["mine"]);
        // Its item is left as before this slice: there, with no organization.
        expect(
          (await db.secret.findUniqueOrThrow({ where: { id: OTHER_ITEM } }))
            .organizationId,
        ).toBeNull();
      });

      it("control: without the link's own key to its organization, that delete fails", async () => {
        await link({ id: "o1", org: OTHER, secret: OTHER_ITEM });

        const seen = await db
          .$transaction(async (tx) => {
            await tx.$executeRawUnsafe(
              `ALTER TABLE item_vault_links DROP CONSTRAINT item_vault_links_organization_id_fkey`,
            );
            const error = await deleteOrganization(tx).then(
              () => "deleted",
              (e: unknown) => String(e),
            );
            throw new Rollback(error);
          })
          .catch((e: unknown) => {
            if (e instanceof Rollback) return e.seen;
            throw e;
          });

        expect(seen).toContain("item_vault_links_secret_in_org_fkey");
        // Rolled back: the key is on again, and the organization is there.
        const keys = await db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_constraint
        WHERE conname = 'item_vault_links_organization_id_fkey'`;
        expect(Number(keys[0]?.n)).toBe(1);
        expect(await db.organization.count({ where: { id: OTHER } })).toBe(1);
        expect(await links()).toEqual(["o1"]);
      });
    });

    describe("the personal vault's owner", () => {
      const own = (vault: string, person: string | null) =>
        db.$executeRaw`UPDATE vaults SET personal_user_id = ${person} WHERE id = ${vault}`;

      it("allows one personal vault per person and organization", async () => {
        await own(VAULT, PERSON);
        await refusedAsDuplicate(
          "organization_id, personal_user_id",
          own(VAULT_2, PERSON),
        );
        // Another person in the same organization, and the same person in
        // another organization, each have their own.
        await own(VAULT_2, PERSON_2);
        await own(OTHER_VAULT, PERSON);
        // Vaults with no person are not counted against each other.
        for (const id of [`${P}plain-1`, `${P}plain-2`]) {
          await db.workspace.create({
            data: { id, name: id, organizationId: ORG },
          });
        }
        expect(
          await db.workspace.count({
            where: { id: { startsWith: P }, personalUserId: null },
          }),
        ).toBe(2);
      });

      it("refuses a person who does not exist", async () => {
        await refusedBy(
          "vaults_personal_user_id_fkey",
          own(VAULT, `${P}no-such-person`),
        );
      });

      it("refuses deleting a person who has a personal vault, and never clears the column", async () => {
        await own(VAULT, PERSON);
        // The control: the same person also MADE a vault. That key is ON
        // DELETE SET NULL, so alone it would let the delete through.
        await db.workspace.update({
          where: { id: VAULT_2 },
          data: { createdByUserId: PERSON_2 },
        });

        await refusedBy(
          "vaults_personal_user_id_fkey",
          db.$executeRaw`DELETE FROM users WHERE id = ${PERSON}`,
        );
        expect(
          (await db.workspace.findUniqueOrThrow({ where: { id: VAULT } }))
            .personalUserId,
        ).toBe(PERSON);

        await db.$executeRaw`DELETE FROM users WHERE id = ${PERSON_2}`;
        expect(await db.user.count({ where: { id: PERSON_2 } })).toBe(0);

        // With the vault gone first, the person can be deleted.
        await db.workspace.delete({ where: { id: VAULT } });
        await db.$executeRaw`DELETE FROM users WHERE id = ${PERSON}`;
        expect(await db.user.count({ where: { id: PERSON } })).toBe(0);
      });
    });

    describe("the hand-written SQL is in the database, and the schema file matches it", () => {
      it("has the two CHECKs and the five partial unique indexes, as written", async () => {
        const checks = await db.$queryRaw<{ name: string; def: string }[]>`
        SELECT conname AS name, pg_get_constraintdef(oid) AS def
        FROM pg_constraint
        WHERE conrelid = 'item_vault_links'::regclass AND contype = 'c'
        ORDER BY conname`;
        expect(checks).toEqual([
          {
            name: "item_vault_links_item_scope_check",
            def: "CHECK ((item_scope = 'organization'::text))",
          },
          {
            name: "item_vault_links_one_item_check",
            def: "CHECK ((num_nonnulls(secret_id, app_connection_id) = 1))",
          },
        ]);

        const indexes = await db.$queryRaw<{ name: string; def: string }[]>`
        SELECT indexname AS name, indexdef AS def
        FROM pg_indexes
        WHERE schemaname = current_schema()
          AND (tablename = 'item_vault_links' OR indexname = 'vaults_organization_id_personal_user_id_key')
          AND indexdef LIKE '% WHERE %'
        ORDER BY indexname`;
        const on = (table: string, columns: string, where: string) =>
          `ON public.${table} USING btree (${columns}) WHERE (${where})`;
        expect(
          indexes.map((i) => [i.name, i.def.replace(/^.*? ON /, "ON ")]),
        ).toEqual([
          [
            "item_vault_links_app_connection_all_vaults_key",
            on(
              "item_vault_links",
              "app_connection_id",
              "(app_connection_id IS NOT NULL) AND (vault_id IS NULL)",
            ),
          ],
          [
            "item_vault_links_app_connection_vault_key",
            on(
              "item_vault_links",
              "app_connection_id, vault_id",
              "(app_connection_id IS NOT NULL) AND (vault_id IS NOT NULL)",
            ),
          ],
          [
            "item_vault_links_secret_all_vaults_key",
            on(
              "item_vault_links",
              "secret_id",
              "(secret_id IS NOT NULL) AND (vault_id IS NULL)",
            ),
          ],
          [
            "item_vault_links_secret_vault_key",
            on(
              "item_vault_links",
              "secret_id, vault_id",
              "(secret_id IS NOT NULL) AND (vault_id IS NOT NULL)",
            ),
          ],
          [
            "vaults_organization_id_personal_user_id_key",
            on(
              "vaults",
              "organization_id, personal_user_id",
              "personal_user_id IS NOT NULL",
            ),
          ],
        ]);
        for (const index of indexes) {
          expect(index.def).toMatch(/^CREATE UNIQUE INDEX /);
        }
      });

      it("has every key of the link table with its delete and update rule", async () => {
        const keys = await db.$queryRaw<{ name: string; def: string }[]>`
        SELECT conname AS name, pg_get_constraintdef(oid) AS def
        FROM pg_constraint
        WHERE contype = 'f'
          AND (conrelid = 'item_vault_links'::regclass
               OR conname = 'vaults_personal_user_id_fkey')
        ORDER BY conname`;
        expect(keys.map((k) => [k.name, k.def.replace(/^.*\) /, "")])).toEqual([
          ["item_vault_links_app_connection_in_org_fkey", "ON DELETE CASCADE"],
          ["item_vault_links_created_by_user_id_fkey", "ON DELETE SET NULL"],
          ["item_vault_links_organization_id_fkey", "ON DELETE CASCADE"],
          ["item_vault_links_secret_in_org_fkey", "ON DELETE CASCADE"],
          ["item_vault_links_vault_in_org_fkey", "ON DELETE CASCADE"],
          [
            "vaults_personal_user_id_fkey",
            "ON UPDATE CASCADE ON DELETE RESTRICT",
          ],
        ]);
      });

      it("the migrated database and the schema file do not differ", () => {
        // What this form adds to CI's drift job: it reads the DATABASE the
        // tests ran on, not a replay of the migration files. What it does
        // not see: a CHECK or a partial index. Prisma ignores both, which is
        // why the two tests above pin them by name and definition.
        const dbPackage = join(
          dirname(fileURLToPath(import.meta.url)),
          "../../../db",
        );
        const run = () =>
          execFileSync(
            join(dbPackage, "node_modules/.bin/prisma"),
            [
              "migrate",
              "diff",
              "--from-url",
              PROOF_URL ?? "",
              "--to-schema-datamodel",
              "./prisma/schema.prisma",
              "--exit-code",
            ],
            { cwd: dbPackage, encoding: "utf8", stdio: "pipe" },
          );
        // Exit 0: no difference. Exit 2 (a difference) throws.
        expect(run()).toContain("No difference detected");
      }, 60_000);
    });
  },
);
