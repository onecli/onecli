// No edition pin: it runs in both CI lanes.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * Connect token writes on a small database pool, on REAL PostgreSQL.
 *
 * Each write runs in a transaction, which holds one database connection
 * until it ends. If the write also waited for a SECOND connection while
 * it held the first, then as many writes in flight as the pool has
 * connections would each wait for one the others hold, and none could
 * finish: every one would fail when its transaction ran out of time.
 *
 * So this file gives the api a pool of two connections and sends more
 * writes at once than that. Every write must be answered, well inside the
 * time a transaction may run. It is its own file because the pool's size
 * is fixed when the database client is first made.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "ctokpool-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const USER = `${P}user`;
const OTHER = `${P}other`;
const VAULT = `${P}v`;
const OTHER_VAULT = `${P}ov`;

/** The connections the api gets. Fewer than the writes sent at once. */
const POOL = 2;
const AT_ONCE = 3;

/**
 * How long a transaction may run before the database client ends it, and
 * so how long a stuck write takes to fail. The writes below must all be
 * answered in much less.
 */
const TRANSACTION_LIMIT_MS = 5_000;
const WELL_INSIDE_MS = 2_000;

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

/** Vaults the stand-in checker says the member cannot use. */
const denied = new Set<string>();

const call = async (
  method: string,
  path: string,
  who: { user: string; org: string } = { user: USER, org: ORG },
) => {
  const res = await app.request(`/v2${path}`, {
    method,
    headers: {
      authorization: `Bearer s-${who.user}`,
      "x-organization-id": who.org,
    },
  });
  await res.text();
  return res.status;
};

const tokenPath = (vault: string) => `/vaults/${vault}/connect-token`;

const liveCount = (vault: string) =>
  db.connectToken.count({ where: { vaultId: vault, revokedAt: null } });

/** The statuses of `calls` sent at once, and how long the slowest took. */
const atOnce = async (calls: (() => Promise<number>)[]) => {
  const started = Date.now();
  const statuses = await Promise.all(calls.map((send) => send()));
  return { statuses, took: Date.now() - started };
};

/** The proof database, with the api's pool cut to `POOL` connections. */
const smallPoolUrl = (url: string): string => {
  const small = new URL(url);
  small.searchParams.set("connection_limit", String(POOL));
  return small.toString();
};

describe.skipIf(!PROOF_URL)(
  "/v2 connect tokens on a small database pool (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      // The client is made on first import, with the pool this names. Any
      // client an earlier file left behind is dropped first.
      const cached = globalThis as {
        prisma?: { $disconnect(): Promise<void> };
      };
      await cached.prisma?.$disconnect();
      delete cached.prisma;
      vi.resetModules();
      process.env.DATABASE_URL = smallPoolUrl(PROOF_URL ?? "");
      process.env.CREDENTIAL_PEPPER_SECRET =
        "pg-proof-credential-pepper-0123456789ab";
      // Signs list cursors. Built here: no key-shaped literal in the file.
      process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
      // Hermetic: the gateway flush is an outbound call.
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}", { status: 200 })),
      );
      ({ db } = await import("@onecli/db"));
      const { createApiApp } = await import("../../app.js");
      const { initSessionEnforcer } =
        await import("../../providers/session-enforcer.js");
      initSessionEnforcer(async () => null);
      const memberOf = async (userId: string, organizationId: string) =>
        (await db.organizationMember.count({
          where: { userId, organizationId, status: { not: "suspended" } },
        })) > 0;
      app = createApiApp(
        {
          getSession: async (request) => {
            const user = (request.headers.get("authorization") ?? "").replace(
              "Bearer s-",
              "",
            );
            return [USER, OTHER].includes(user)
              ? { id: `${user}-auth`, email: `${user}@example.com` }
              : null;
          },
        },
        {
          hooks: {
            accessCheck: {
              roleOf: async (userId, organizationId) =>
                (await memberOf(userId, organizationId)) ? "owner" : null,
              canUseVault: async (userId, vault) =>
                !denied.has(vault.id) &&
                (await memberOf(userId, vault.organizationId)),
              anotherOwnerOf: async () => null,
              seesOrgRules: async () => false,
            },
          },
        },
      );
    });

    const clean = async () => {
      const orgs = { in: [ORG, OTHER_ORG] };
      const vaults = (
        await db.workspace.findMany({
          where: { organizationId: orgs },
          select: { id: true },
        })
      ).map((w) => w.id);
      await db.auditLog.deleteMany({ where: { organizationId: orgs } });
      await db.accessProfile.deleteMany({ where: { organizationId: orgs } });
      await db.workspace.deleteMany({ where: { id: { in: vaults } } });
      await db.organizationMember.deleteMany({
        where: { organizationId: orgs },
      });
      await db.user.deleteMany({ where: { id: { in: [USER, OTHER] } } });
      await db.organization.deleteMany({ where: { id: orgs } });
    };

    beforeEach(async () => {
      denied.clear();
      await clean();
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      for (const [org, user, vault] of [
        [ORG, USER, VAULT],
        [OTHER_ORG, OTHER, OTHER_VAULT],
      ] as const) {
        await db.organization.create({
          data: { id: org, name: org, slug: `${org}-slug` },
        });
        await db.user.create({
          data: {
            id: user,
            email: `${user}@example.com`,
            externalAuthId: `${user}-auth`,
          },
        });
        await db.organizationMember.create({
          data: {
            organizationId: org,
            userId: user,
            userEmail: `${user}@example.com`,
            role: "owner",
          },
        });
        await db.workspace.create({
          data: {
            id: vault,
            name: vault,
            organizationId: org,
            accessProfile: vaultAccessProfileCreate(org),
          },
        });
      }
    });

    afterAll(async () => {
      if (db) {
        await clean();
        await db.$disconnect();
      }
      // The next file makes its own client, with the pool it asks for.
      delete (globalThis as { prisma?: unknown }).prisma;
      vi.unstubAllGlobals();
    });

    it("the api's pool here really is smaller than the writes sent at once", async () => {
      expect(POOL).toBeLessThan(AT_ONCE);
      expect(WELL_INSIDE_MS).toBeLessThan(TRANSACTION_LIMIT_MS);
      expect(
        new URL(process.env.DATABASE_URL ?? "").searchParams.get(
          "connection_limit",
        ),
      ).toBe(String(POOL));
      // Seen from outside: three 0.4 s reads at once on two connections
      // take two rounds, not one. On a larger pool they take one, and
      // the cases below would prove nothing.
      const started = Date.now();
      await Promise.all(
        Array.from(
          { length: AT_ONCE },
          () => db.$queryRaw`SELECT 1 AS done FROM pg_sleep(0.4)`,
        ),
      );
      expect(Date.now() - started).toBeGreaterThanOrEqual(750);
    });

    it("more rotations at once than the pool has connections are all answered", async () => {
      expect(await call("POST", tokenPath(VAULT))).toBe(201);
      const { statuses, took } = await atOnce(
        Array.from(
          { length: AT_ONCE },
          () => () => call("POST", tokenPath(VAULT)),
        ),
      );
      expect(statuses).toEqual([201, 201, 201]);
      expect(took).toBeLessThan(WELL_INSIDE_MS);
      expect(await liveCount(VAULT)).toBe(1);
      expect(await db.connectToken.count({ where: { vaultId: VAULT } })).toBe(
        1 + AT_ONCE,
      );
      // Each one left its audit row: the token and the row commit together.
      expect(
        await db.auditLog.count({
          where: { organizationId: ORG, service: "connect-token" },
        }),
      ).toBe(1 + AT_ONCE);
    });

    it("more turn-offs at once than the pool has connections are all answered: one wins", async () => {
      expect(await call("POST", tokenPath(VAULT))).toBe(201);
      const { statuses, took } = await atOnce(
        Array.from(
          { length: AT_ONCE },
          () => () => call("DELETE", tokenPath(VAULT)),
        ),
      );
      expect([...statuses].sort()).toEqual([204, 404, 404]);
      expect(took).toBeLessThan(WELL_INSIDE_MS);
      expect(await liveCount(VAULT)).toBe(0);
    });

    it("rotations and turn-offs mixed, on two vaults, are all answered", async () => {
      expect(await call("POST", tokenPath(VAULT))).toBe(201);
      const other = { user: OTHER, org: OTHER_ORG };
      const { statuses, took } = await atOnce([
        () => call("POST", tokenPath(VAULT)),
        () => call("DELETE", tokenPath(VAULT)),
        () => call("POST", tokenPath(OTHER_VAULT), other),
        () => call("POST", tokenPath(OTHER_VAULT), other),
        () => call("GET", tokenPath(VAULT)),
      ]);
      expect(statuses[0]).toBe(201);
      expect(statuses[1]).toBe(204);
      expect(statuses.slice(2)).toEqual([201, 201, 200]);
      expect(took).toBeLessThan(WELL_INSIDE_MS);
      expect(await liveCount(OTHER_VAULT)).toBe(1);
    });

    it("a foreign or unusable vault is 404 before any write", async () => {
      expect(await call("POST", tokenPath(VAULT))).toBe(201);
      const before = await db.connectToken.findMany({
        where: { vaultId: VAULT },
        orderBy: { createdAt: "asc" },
      });
      const tokenAudits = () =>
        db.auditLog.count({
          where: {
            organizationId: { in: [ORG, OTHER_ORG] },
            service: "connect-token",
          },
        });
      expect(await tokenAudits()).toBe(1);

      // The other organization's member names this vault, several at once.
      const other = { user: OTHER, org: OTHER_ORG };
      const foreign = await atOnce([
        () => call("POST", tokenPath(VAULT), other),
        () => call("DELETE", tokenPath(VAULT), other),
        () => call("POST", tokenPath(VAULT), other),
      ]);
      expect(foreign.statuses).toEqual([404, 404, 404]);

      // The vault's own member, once the checker says they cannot use it.
      denied.add(VAULT);
      const refused = await atOnce([
        () => call("POST", tokenPath(VAULT)),
        () => call("DELETE", tokenPath(VAULT)),
        () => call("POST", tokenPath(VAULT)),
      ]);
      expect(refused.statuses).toEqual([404, 404, 404]);

      expect(
        await db.connectToken.findMany({
          where: { vaultId: VAULT },
          orderBy: { createdAt: "asc" },
        }),
      ).toEqual(before);
      expect(await liveCount(VAULT)).toBe(1);
      // A refused write recorded no change to a token.
      expect(await tokenAudits()).toBe(1);
      // The api's own record of a refused call is another kind of row: one
      // failed request per call, in the caller's name and organization,
      // "create" for a POST and "delete" for a DELETE. Six calls, six rows.
      const failures = await db.auditLog.findMany({
        where: {
          organizationId: { in: [ORG, OTHER_ORG] },
          service: { not: "connect-token" },
        },
        select: {
          action: true,
          service: true,
          status: true,
          userId: true,
          organizationId: true,
        },
      });
      const failed = (
        action: string,
        userId: string,
        organizationId: string,
      ) => ({
        action,
        service: "api-request",
        status: "failure",
        userId,
        organizationId,
      });
      const byCall = (
        a: { action: string; userId: string | null },
        b: typeof a,
      ) => `${a.userId} ${a.action}`.localeCompare(`${b.userId} ${b.action}`);
      expect([...failures].sort(byCall)).toEqual(
        [
          failed("create", OTHER, OTHER_ORG),
          failed("create", OTHER, OTHER_ORG),
          failed("delete", OTHER, OTHER_ORG),
          failed("create", USER, ORG),
          failed("create", USER, ORG),
          failed("delete", USER, ORG),
        ].sort(byCall),
      );
    });
  },
);
