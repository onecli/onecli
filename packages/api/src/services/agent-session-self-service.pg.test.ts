import { randomBytes } from "node:crypto";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";
import type { AgentSessionPrincipal } from "./agent-session-auth.js";
import type { PersonSessionCaller } from "./agent-session-service.js";
import type { PermissionWrite } from "./permission-service.js";

/**
 * What an agent session reads about its own services on REAL PostgreSQL: a
 * page of them with the cursor of the next, and one service with the
 * actions of its app. A chat app reads both through `list_services`.
 *
 * The session's vault holds four keys and an app with actions (Attio). A
 * second vault of the same organization and a vault of another organization
 * each hold a key of their own in every test, so each fence is proved
 * against rows that exist.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

const P = "selfsvc-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}org-2`;
const ORGS = [ORG, OTHER_ORG];
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const OTHER_VAULT = `${P}other-vault`;
const VAULTS = [VAULT, VAULT_2, OTHER_VAULT];
const USER = `${P}user`;
const OTHER_USER = `${P}other-user`;
const USERS = [USER, OTHER_USER];
const KEY_A = `${P}key-a`;
const KEY_B = `${P}key-b`;
const KEY_C = `${P}key-c`;
const KEY_D = `${P}key-d`;
const ATTIO = `${P}attio`;
const VAULT_2_KEY = `${P}vault-2-key`;
const OTHER_KEY = `${P}other-key`;
// Oldest first. The list is newest first.
const VAULT_SERVICES = [KEY_A, KEY_B, KEY_C, KEY_D, ATTIO];
const NOW = new Date("2026-12-23T12:00:00Z");
const STORED_VALUE = "stored-value-9d2c";

const NO_SUCH_SERVICE = {
  code: "NOT_FOUND",
  message: "This session has no such service.",
};

let db: Db;
let sessions: typeof import("./agent-session-service.js");
let auth: typeof import("./agent-session-auth.js");
let self: typeof import("./agent-session-self-service.js");
let permissions: typeof import("./permission-service.js");
let linkHooks: typeof import("../providers/hooks/service-link-hooks.js");
let providers: typeof import("../providers/index.js");
let errors: typeof import("./errors.js");

const person = (userId = USER, organizationId = ORG): PersonSessionCaller => ({
  userId,
  userEmail: `${userId}@x.test`,
  organizationId,
});

/** A session of the vault with these services, as its checked token names it. */
const sessionWith = async (
  services: "all" | readonly string[],
  vaultId = VAULT,
): Promise<AgentSessionPrincipal> => {
  const { token } = await sessions.startAgentSession(
    person(),
    { vaultId, services },
    NOW,
  );
  const principal = await auth.authenticateAgentSession(token, NOW);
  if (!principal) throw new Error("the token did not check out");
  return principal;
};

/** Sets what the vault's sessions may do with one of its services. */
const allow = async (
  service:
    | { table: "secret"; id: string }
    | { table: "connection"; id: string; provider: string },
  write: PermissionWrite,
) => {
  permissions.assertPermissionWrite(service, write);
  await permissions.withVaultPolicyTx(VAULT, USER, async (tx) => {
    await permissions.deleteServicePermissionsInTx(tx, VAULT, service);
    await permissions.writeServicePermissionsInTx(
      tx,
      ORG,
      VAULT,
      service,
      write,
      USER,
    );
  });
};

/** How a read was refused: its code and its sentence. */
const refusalOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (err) {
    if (err instanceof errors.ServiceError) {
      return { code: err.code, message: err.message };
    }
    throw err;
  }
  throw new Error("the read was not refused");
};

/** Every page of a session's services, `limit` at a time. */
const everyPage = async (principal: AgentSessionPrincipal, limit: number) => {
  const pages: string[][] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await self.pageAgentSessionServices(principal, {
      limit,
      cursor,
    });
    pages.push(page.data.map((service) => service.id));
    if (page.nextCursor === null) return pages;
    cursor = page.nextCursor;
    if (pages.length > 20) throw new Error("the list does not end");
  }
};

const reset = async () => {
  await db.auditLog.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.agentSession.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.policyRuleV2.deleteMany({ where: { workspaceId: { in: VAULTS } } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.appConnection.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  await db.user.deleteMany({ where: { id: { in: USERS } } });
};

describe.skipIf(!PROOF_URL)(
  "a session's own services (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.CREDENTIAL_PEPPER_SECRET =
        "pg-proof-credential-pepper-0123456789ab";
      // The key a page's cursor is signed with comes from this one.
      process.env.SECRET_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}", { status: 200 })),
      );
      ({ db } = await import("@onecli/db"));
      sessions = await import("./agent-session-service.js");
      auth = await import("./agent-session-auth.js");
      self = await import("./agent-session-self-service.js");
      permissions = await import("./permission-service.js");
      linkHooks = await import("../providers/hooks/service-link-hooks.js");
      providers = await import("../providers/index.js");
      errors = await import("./errors.js");
      await reset();
    });

    afterAll(async () => {
      linkHooks?.initServiceLinkHooks(null);
      providers?.initResourceHooks(null);
      providers?.initRuleActionGate(null);
      if (db) await reset();
      vi.unstubAllGlobals();
      await db?.$disconnect();
    });

    beforeEach(async () => {
      linkHooks.initServiceLinkHooks(null);
      providers.initResourceHooks(null);
      providers.initRuleActionGate({ assertAllowed: async () => {} });
      providers.initPolicyValidator({ validate: async () => {} });
      await reset();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service.js");
      for (const id of USERS) {
        await db.user.create({
          data: { id, email: `${id}@x.test`, externalAuthId: id, name: id },
        });
      }
      for (const id of ORGS) {
        await db.organization.create({ data: { id, name: id, slug: id } });
      }
      for (const [organizationId, userId] of [
        [ORG, USER],
        [OTHER_ORG, OTHER_USER],
      ] as const) {
        await db.organizationMember.create({
          data: {
            organizationId,
            userId,
            userEmail: `${userId}@x.test`,
            role: "owner",
          },
        });
      }
      for (const [id, organizationId] of [
        [VAULT, ORG],
        [VAULT_2, ORG],
        [OTHER_VAULT, OTHER_ORG],
      ] as const) {
        await db.workspace.create({
          data: {
            id,
            name: id,
            slug: id,
            organizationId,
            accessProfile: vaultAccessProfileCreate(organizationId),
          },
        });
      }
      // Each service a minute after the one before, so the order is known.
      const madeAt = (n: number) => new Date(NOW.getTime() - (10 - n) * 60_000);
      const keys: [string, string, string][] = [
        [KEY_A, VAULT, ORG],
        [KEY_B, VAULT, ORG],
        [KEY_C, VAULT, ORG],
        [KEY_D, VAULT, ORG],
        [VAULT_2_KEY, VAULT_2, ORG],
        [OTHER_KEY, OTHER_VAULT, OTHER_ORG],
      ];
      for (const [n, [id, workspaceId, organizationId]] of keys.entries()) {
        await db.secret.create({
          data: {
            id,
            name: id,
            type: "generic",
            encryptedValue: STORED_VALUE,
            hostPattern: `${id}.example.com`,
            scope: "workspace",
            workspaceId,
            organizationId,
            createdAt: madeAt(n),
          },
        });
      }
      await db.appConnection.create({
        data: {
          id: ATTIO,
          provider: "attio",
          label: "Attio",
          credentials: STORED_VALUE,
          status: "connected",
          scope: "workspace",
          workspaceId: VAULT,
          connectedAt: madeAt(keys.length),
        },
      });
    });

    describe("the accounts of one app", () => {
      const account = (
        id: string,
        provider: string,
        workspaceId: string,
        minutesAgo: number,
        over: { status?: string; deletedAt?: Date } = {},
      ) =>
        db.appConnection.create({
          data: {
            id: `${P}${id}`,
            provider,
            label: id,
            credentials: STORED_VALUE,
            status: "connected",
            scope: "workspace",
            workspaceId,
            connectedAt: new Date(NOW.getTime() - minutesAgo * 60_000),
            ...over,
          },
        });

      it("are the session's own, newest first, and nothing else", async () => {
        await account("work", "gmail", VAULT, 9);
        await account("home", "gmail", VAULT, 8, { status: "expired" });
        await account("drive", "google-drive", VAULT, 7);
        // Gmail that is not this session's: a sibling vault's, another
        // organization's, a removed one, and one it was not given.
        await account("sibling", "gmail", VAULT_2, 6);
        await account("foreign", "gmail", OTHER_VAULT, 5);
        const principal = await sessionWith("all");
        await account("late", "gmail", VAULT, 4);
        expect(await self.listAgentSessionAccounts(principal, "gmail")).toEqual(
          [
            { id: `${P}home`, name: "home", state: "needs_reconnecting" },
            { id: `${P}work`, name: "work", state: "working" },
          ],
        );
        await db.appConnection.update({
          where: { id: `${P}home` },
          data: { deletedAt: NOW },
        });
        expect(
          (await self.listAgentSessionAccounts(principal, "gmail")).map(
            ({ id }) => id,
          ),
        ).toEqual([`${P}work`]);
      });

      it("are none for an app the session has no account of", async () => {
        const principal = await sessionWith("all");
        expect(await self.listAgentSessionAccounts(principal, "gmail")).toEqual(
          [],
        );
        expect(
          await self.listAgentSessionAccounts(await sessionWith([]), "attio"),
        ).toEqual([]);
      });
    });

    describe("a page of the list", () => {
      it("pages to the end, newest first, each service once", async () => {
        const principal = await sessionWith("all");
        const whole = await self.listAgentSessionServices(principal, {
          after: null,
          take: 50,
        });
        expect(whole.map((service) => service.id).sort()).toEqual(
          [...VAULT_SERVICES].sort(),
        );
        const newestFirst = [...whole].sort(
          (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
        );
        expect(whole).toEqual(newestFirst);

        const pages = await everyPage(principal, 2);
        expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
        expect(pages.flat()).toEqual(whole.map((service) => service.id));
      });

      it("answers no cursor when the page holds the rest, even a full one", async () => {
        const principal = await sessionWith("all");
        const exact = await self.pageAgentSessionServices(principal, {
          limit: VAULT_SERVICES.length,
        });
        expect(exact.data).toHaveLength(VAULT_SERVICES.length);
        expect(exact.nextCursor).toBeNull();

        const roomy = await self.pageAgentSessionServices(principal, {
          limit: 100,
        });
        expect(roomy.data).toHaveLength(VAULT_SERVICES.length);
        expect(roomy.nextCursor).toBeNull();
      });

      it("shows a session with chosen services only those, a page at a time", async () => {
        const principal = await sessionWith([KEY_B, KEY_D, ATTIO]);
        const pages = await everyPage(principal, 1);
        expect(pages.map((page) => page.length)).toEqual([1, 1, 1]);
        expect(pages.flat().sort()).toEqual([ATTIO, KEY_B, KEY_D].sort());
      });

      it("shows a session that was given nothing an empty page", async () => {
        const principal = await sessionWith([]);
        expect(
          await self.pageAgentSessionServices(principal, { limit: 50 }),
        ).toEqual({ data: [], nextCursor: null });
      });

      it("does not show a service the vault got after the session started", async () => {
        const principal = await sessionWith("all");
        await db.secret.create({
          data: {
            id: `${P}late-key`,
            name: "late",
            type: "generic",
            encryptedValue: STORED_VALUE,
            hostPattern: "late.example.com",
            scope: "workspace",
            workspaceId: VAULT,
            organizationId: ORG,
          },
        });
        const page = await self.pageAgentSessionServices(principal, {
          limit: 50,
        });
        expect(page.data.map((service) => service.id).sort()).toEqual(
          [...VAULT_SERVICES].sort(),
        );
      });

      it("refuses the cursor of another session's list", async () => {
        const mine = await sessionWith("all");
        const theirs = await sessionWith("all");
        const { nextCursor } = await self.pageAgentSessionServices(theirs, {
          limit: 2,
        });
        if (nextCursor === null) throw new Error("the list has one page");
        expect(
          await refusalOf(
            self.pageAgentSessionServices(mine, {
              limit: 2,
              cursor: nextCursor,
            }),
          ),
        ).toMatchObject({ code: "BAD_REQUEST" });
        // Its own session still pages with it.
        const next = await self.pageAgentSessionServices(theirs, {
          limit: 2,
          cursor: nextCursor,
        });
        expect(next.data).toHaveLength(2);
      });

      it.each([
        ["no cursor of this api", "not-a-cursor"],
        ["a cursor with its signature changed", "changed"],
      ])("refuses %s", async (_name, kind) => {
        const principal = await sessionWith("all");
        const { nextCursor } = await self.pageAgentSessionServices(principal, {
          limit: 2,
        });
        if (nextCursor === null) throw new Error("the list has one page");
        const cursor =
          kind === "changed"
            ? `${nextCursor.slice(0, -2)}${nextCursor.endsWith("AA") ? "BB" : "AA"}`
            : kind;
        expect(
          await refusalOf(
            self.pageAgentSessionServices(principal, { limit: 2, cursor }),
          ),
        ).toMatchObject({ code: "BAD_REQUEST" });
      });

      it("a session read under another vault or organization lists nothing", async () => {
        const principal = await sessionWith("all");
        for (const changes of [
          { vaultId: VAULT_2 },
          { organizationId: OTHER_ORG },
          { organizationId: OTHER_ORG, vaultId: OTHER_VAULT },
        ]) {
          const page = await self.pageAgentSessionServices(
            { ...principal, ...changes },
            { limit: 50 },
          );
          expect(page).toEqual({ data: [], nextCursor: null });
        }
      });
    });

    describe("one service", () => {
      it("answers an app with actions at mixed levels: each action by its name and its level", async () => {
        await allow(
          { table: "connection", id: ATTIO, provider: "attio" },
          {
            service: "allow",
            otherReads: "allow",
            otherWrites: "ask",
            tools: [
              { tool: "create_record", level: "ask" },
              { tool: "delete_record", level: "never" },
            ],
          },
        );
        const principal = await sessionWith([KEY_A, ATTIO]);
        const detail = await self.getAgentSessionService(principal, ATTIO);

        expect(detail).toMatchObject({
          id: ATTIO,
          kind: "app",
          app: "attio",
          hosts: ["api.attio.com"],
          allows: ["read", "write"],
          needsApproval: true,
          state: "working",
          otherReads: "allow",
          otherWrites: "ask",
        });
        const levels = new Map(
          detail.actions.map((action) => [action.tool, action.level]),
        );
        expect(levels.get("create_record")).toBe("ask");
        expect(levels.get("delete_record")).toBe("never");
        expect(levels.get("get_record")).toBe("allow");
        expect(levels.get("list_objects")).toBe("allow");
        // Every action of the app's catalog, each once.
        expect([...levels.keys()].sort()).toEqual(
          [...permissions.toolClassesOf("attio").keys()].sort(),
        );
        expect(detail.actions).toHaveLength(levels.size);
        expect(
          detail.actions.find((action) => action.tool === "create_record"),
        ).toEqual({
          tool: "create_record",
          name: "Create record",
          description: expect.any(String),
          class: "write",
          level: "ask",
        });
      });

      it("says an app needs approval when only what is none of its actions asks", async () => {
        // Its writing actions have a level of their own, so other writes is
        // the one level left that asks.
        const writes = [...permissions.toolClassesOf("attio")]
          .filter(([, cls]) => cls === "write")
          .map(([tool]) => ({ tool, level: "allow" as const }));
        await allow(
          { table: "connection", id: ATTIO, provider: "attio" },
          {
            service: "allow",
            otherReads: "allow",
            otherWrites: "ask",
            tools: writes,
          },
        );
        const principal = await sessionWith([ATTIO]);
        const detail = await self.getAgentSessionService(principal, ATTIO);
        expect(detail.actions.some((action) => action.level === "ask")).toBe(
          false,
        );
        expect(detail).toMatchObject({
          allows: ["read", "write"],
          needsApproval: true,
          otherWrites: "ask",
        });
      });

      // Every query is the same request to the gateway, so the vault's own
      // page lists them all while one can be used. The agent is told only
      // the one monday would answer.
      it("tells an agent only the actions its connection can use, not the ones that share a request with them", async () => {
        const id = `${P}monday`;
        await db.appConnection.create({
          data: {
            id,
            provider: "monday",
            label: "monday.com",
            credentials: STORED_VALUE,
            status: "connected",
            scope: "workspace",
            workspaceId: VAULT,
            scopes: ["boards:read"],
          },
        });
        await allow(
          { table: "connection", id, provider: "monday" },
          { service: "allow", tools: [] },
        );
        const detail = await self.getAgentSessionService(
          await sessionWith([id]),
          id,
        );
        expect(detail.actions).toEqual([
          {
            tool: "query_boards",
            name: expect.any(String),
            description: expect.any(String),
            class: "read",
            level: "allow",
          },
        ]);

        // A level set on a query it is not told of decides this one too.
        await allow(
          { table: "connection", id, provider: "monday" },
          {
            service: "allow",
            tools: [{ tool: "query_users", level: "never" }],
          },
        );
        const blocked = await self.getAgentSessionService(
          await sessionWith([id]),
          id,
        );
        expect(blocked.actions.map(({ tool, level }) => [tool, level])).toEqual(
          [["query_boards", "never"]],
        );
      });

      it("answers a key one level for everything, and no actions", async () => {
        await allow(
          { table: "secret", id: KEY_A },
          { service: "ask", tools: [] },
        );
        const principal = await sessionWith([KEY_A, ATTIO]);
        expect(
          await self.getAgentSessionService(principal, KEY_A),
        ).toMatchObject({
          id: KEY_A,
          kind: "api_key",
          app: null,
          hosts: [`${KEY_A}.example.com`],
          allows: ["read", "write"],
          needsApproval: true,
          otherReads: "ask",
          otherWrites: "ask",
          actions: [],
        });
      });

      it("answers a key that is never to be used: nothing allowed, and the level said", async () => {
        await allow(
          { table: "secret", id: KEY_A },
          { service: "never", tools: [] },
        );
        const principal = await sessionWith([KEY_A]);
        expect(
          await self.getAgentSessionService(principal, KEY_A),
        ).toMatchObject({
          allows: [],
          needsApproval: false,
          otherReads: "never",
          otherWrites: "never",
        });
      });

      it("answers a service with no permission row as not set: nothing allowed", async () => {
        const principal = await sessionWith([KEY_B, ATTIO]);
        expect(
          await self.getAgentSessionService(principal, KEY_B),
        ).toMatchObject({
          id: KEY_B,
          allows: [],
          needsApproval: false,
          otherReads: null,
          otherWrites: null,
          actions: [],
        });

        const app = await self.getAgentSessionService(principal, ATTIO);
        expect(app).toMatchObject({
          allows: [],
          needsApproval: false,
          otherReads: null,
          otherWrites: null,
        });
        expect(app.actions.length).toBeGreaterThan(0);
        expect(app.actions.every((action) => action.level === null)).toBe(true);
      });

      it("answers the same service the list shows", async () => {
        await allow(
          { table: "secret", id: KEY_C },
          { service: "allow", tools: [] },
        );
        const principal = await sessionWith([KEY_C]);
        const page = await self.pageAgentSessionServices(principal, {
          limit: 50,
        });
        const detail = await self.getAgentSessionService(principal, KEY_C);
        expect(page.data).toHaveLength(1);
        expect(detail).toMatchObject({ ...page.data[0] });
      });

      it.each([
        ["a service of its vault that it was not given", KEY_D],
        ["an app of its vault that it was not given", ATTIO],
        ["a service of another vault", VAULT_2_KEY],
        ["a service of another organization", OTHER_KEY],
        ["a service that does not exist", `${P}nothing`],
        ["no id", ""],
      ])("refuses %s as not found", async (_name, id) => {
        const principal = await sessionWith([KEY_A, KEY_B]);
        expect(
          await refusalOf(self.getAgentSessionService(principal, id)),
        ).toEqual(NO_SUCH_SERVICE);
      });

      it("refuses a service the vault no longer has", async () => {
        const principal = await sessionWith([KEY_A, KEY_B]);
        await db.secret.update({
          where: { id: KEY_A },
          data: { deletedAt: NOW },
        });
        expect(
          await refusalOf(self.getAgentSessionService(principal, KEY_A)),
        ).toEqual(NO_SUCH_SERVICE);
        expect((await self.getAgentSessionService(principal, KEY_B)).id).toBe(
          KEY_B,
        );
      });

      it("a session read under another vault or organization finds nothing", async () => {
        const principal = await sessionWith([KEY_A]);
        for (const changes of [
          { vaultId: VAULT_2 },
          { organizationId: OTHER_ORG },
          { organizationId: OTHER_ORG, vaultId: OTHER_VAULT },
        ]) {
          expect(
            await refusalOf(
              self.getAgentSessionService({ ...principal, ...changes }, KEY_A),
            ),
          ).toEqual(NO_SUCH_SERVICE);
        }
      });
    });

    describe("what no answer carries", () => {
      it("never a value, a method, a path, or where an action is called", async () => {
        await allow(
          { table: "connection", id: ATTIO, provider: "attio" },
          {
            service: "allow",
            tools: [{ tool: "delete_record", level: "never" }],
          },
        );
        await allow(
          { table: "secret", id: KEY_A },
          { service: "allow", tools: [] },
        );
        const principal = await sessionWith([KEY_A, ATTIO]);
        const page = await self.pageAgentSessionServices(principal, {
          limit: 50,
        });
        const app = await self.getAgentSessionService(principal, ATTIO);
        const key = await self.getAgentSessionService(principal, KEY_A);

        const LISTED = [
          "allows",
          "app",
          "createdAt",
          "example",
          "hosts",
          "id",
          "kind",
          "name",
          "needsApproval",
          "state",
        ];
        const DETAIL = [...LISTED, "actions", "otherReads", "otherWrites"];
        for (const service of page.data) {
          expect(Object.keys(service).sort()).toEqual(LISTED);
        }
        for (const detail of [app, key]) {
          expect(Object.keys(detail).sort()).toEqual([...DETAIL].sort());
        }
        for (const action of app.actions) {
          expect(Object.keys(action).sort()).toEqual([
            "class",
            "description",
            "level",
            "name",
            "tool",
          ]);
        }

        const said = JSON.stringify([page, app, key]);
        expect(said).not.toContain(STORED_VALUE);
        // The paths and the methods of Attio's catalog stay out.
        expect(said).not.toContain("/v2/objects");
        expect(said).not.toContain("pathPattern");
        expect(said).not.toContain("hostPattern");
        expect(said).not.toMatch(/"method"/);
        // The example names the token by its variable and never writes one.
        expect(said).not.toContain("oc_agent_");
        expect(key.example).toContain("$ONECLI_AGENT_TOKEN");
      });
    });
  },
);
