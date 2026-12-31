// No edition pin: it runs in both CI lanes. A stand-in access checker (any
// member may use any vault of their organization, as keys.pg.test.ts does)
// keeps one law in both. The real checker is private, with its own suite.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * The `/v2` vault reads in the public build, on REAL PostgreSQL: no access
 * checker, so every member uses every vault of their organization. What
 * must hold in every build: another organization's ids answer 404, and no
 * planted value reaches any answer. The full suite (sharing, role checks,
 * paging, permissions) is in the private folder.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "v2reads-pub-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const USER = `${P}user`;
const OTHER = `${P}other`;
const VAULT = `${P}v`;
const OTHER_VAULT = `${P}ov`;
const SECRET = `${P}s`;
const CONN = `${P}c`;
const SESSION = `${P}a`;
const AWS_CONN = `${P}c-aws`;
const ORG_CONN = `${P}c-org`;
// AWS's documented example key id, built in parts.
const AWS_KEY_ID = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
const PLANTED = "PLANTED-VALUE-public-3c2b1a-do-not-leak";

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

const get = (path: string, user = USER, org = ORG) =>
  app.request(`/v2${path}`, {
    headers: { authorization: `Bearer s-${user}`, "x-organization-id": org },
  });

describe.skipIf(!PROOF_URL)(
  "/v2 vault reads, public build (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      // A test value, in parts so the file holds no key-shaped literal.
      process.env.OAUTH_STATE_SECRET = [
        "pg-proof-cursor-secret",
        "0123456789",
      ].join("-");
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
              canUseVault: (userId, vault) =>
                memberOf(userId, vault.organizationId),
              anotherOwnerOf: async () => null,
              seesOrgRules: async () => false,
            },
            // An organization that limits no app, as one in "open" mode
            // answers. A build that installs no filter reads the same.
            appFilter: { getAvailableProviders: async () => null },
          },
        },
      );
    });

    const clean = async () => {
      const vaults = [
        VAULT,
        OTHER_VAULT,
        `${P}v-later`,
        `${P}v-slug`,
        `${P}v-peer`,
      ];
      await db.appConfig.deleteMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      });
      await db.requestLog.deleteMany({
        where: { workspaceId: { in: vaults } },
      });
      // Deleting a vault below deletes its agent sessions with it.
      await db.serviceVersion.deleteMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      });
      await db.secret.deleteMany({ where: { workspaceId: { in: vaults } } });
      await db.appConnection.deleteMany({
        where: { workspaceId: { in: vaults } },
      });
      // An organization's own connection names no vault.
      await db.appConnection.deleteMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      });
      await db.workspace.deleteMany({ where: { id: { in: vaults } } });
      // Failure audit rows name these users; they would block the
      // user delete below.
      await db.auditLog.deleteMany({
        where: { userId: { in: [USER, OTHER] } },
      });
      await db.organizationMember.deleteMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      });
      await db.user.deleteMany({
        where: { id: { in: [USER, OTHER, `${P}adder`, `${P}peer`] } },
      });
      await db.organization.deleteMany({
        where: { id: { in: [ORG, OTHER_ORG] } },
      });
    };

    beforeEach(async () => {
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
      await db.secret.create({
        data: {
          id: SECRET,
          workspaceId: VAULT,
          name: "key",
          type: "generic",
          encryptedValue: PLANTED,
          hostPattern: "api.example.com",
          injectionConfig: { headerName: "x-key", valueFormat: PLANTED },
          metadata: { note: PLANTED },
        },
      });
      await db.appConnection.create({
        data: {
          id: CONN,
          workspaceId: VAULT,
          provider: "github",
          credentials: PLANTED,
          metadata: { token: PLANTED },
        },
      });
      await db.agentSession.create({
        data: {
          id: SESSION,
          organizationId: ORG,
          vaultId: VAULT,
          name: "bot",
          tokenId: `${SESSION}-token`,
          secretHash: `${SESSION}-hash`,
          startedByUserId: USER,
          startedVia: "dashboard",
        },
      });
    });

    afterAll(async () => {
      if (db) await clean();
      await db?.$disconnect();
    });

    const paths = [
      `/vaults/${VAULT}`,
      `/vaults/${VAULT}/services`,
      `/services/${SECRET}`,
      `/services/${CONN}`,
      `/services/${SECRET}/permissions`,
      `/services/${CONN}/permissions`,
      `/services/${SECRET}/connect-fields`,
      `/services/${CONN}/connect-fields`,
      `/agent-sessions/${SESSION}`,
    ];
    /** A list with a filter: it answers a page, never a 404. */
    const sessionsOnVault = `/agent-sessions?vault=${VAULT}`;

    it("the owner reads every route, and no answer carries a value", async () => {
      for (const path of [
        ...paths,
        sessionsOnVault,
        "/vaults",
        "/agent-sessions",
      ]) {
        const res = await get(path);
        expect({ path, status: res.status }).toEqual({ path, status: 200 });
        const text = await res.text();
        expect(text).not.toContain(PLANTED);
        expect(text).not.toContain("aoc_");
        expect(text.toLowerCase()).not.toContain("encrypted");
      }
    });

    it("a service answers when it was made, last rotated and last used", async () => {
      const used = new Date("2026-11-20T08:00:00.000Z");
      const rotated = new Date("2026-10-01T00:00:00.000Z");
      await db.secret.update({
        where: { id: SECRET },
        data: { lastUsedAt: used, rotatedAt: rotated },
      });
      const { serviceSchema } = await import("./services.js");
      const key = serviceSchema.parse(
        await (await get(`/services/${SECRET}`)).json(),
      );
      expect(key.rotatedAt).toBe(rotated.toISOString());
      expect(key.lastUsedAt).toBe(used.toISOString());
      const app = serviceSchema.parse(
        await (await get(`/services/${CONN}`)).json(),
      );
      expect(app.lastUsedAt).toBeNull();
      const list = serviceSchema
        .array()
        .parse((await (await get(`/vaults/${VAULT}/services`)).json()).data);
      expect(list.find((i) => i.id === SECRET)?.lastUsedAt).toBe(
        used.toISOString(),
      );
    });

    it("the services list takes a kind, and a page of one kind never continues another's", async () => {
      const LLM = `${SECRET}-llm`;
      const SECOND = `${SECRET}-two`;
      await db.secret.createMany({
        data: [
          {
            id: LLM,
            workspaceId: VAULT,
            name: "model key",
            type: "anthropic",
            encryptedValue: PLANTED,
            hostPattern: "api.anthropic.com",
          },
          {
            id: SECOND,
            workspaceId: VAULT,
            name: "second key",
            type: "generic",
            encryptedValue: PLANTED,
            hostPattern: "api.example.org",
          },
        ],
      });
      try {
        const ids = async (query: string) => {
          const res = await get(`/vaults/${VAULT}/services${query}`);
          expect({ query, status: res.status }).toEqual({ query, status: 200 });
          const body = (await res.json()) as {
            data: { id: string; kind: string }[];
            nextCursor: string | null;
          };
          return body;
        };
        expect((await ids("")).data.map((s) => s.id).sort()).toEqual(
          [SECRET, CONN, LLM, SECOND].sort(),
        );
        expect((await ids("?kind=app")).data.map((s) => s.id)).toEqual([CONN]);
        expect((await ids("?kind=llm_key")).data.map((s) => s.id)).toEqual([
          LLM,
        ]);
        const keys = await ids("?kind=api_key");
        expect(keys.data.map((s) => s.id).sort()).toEqual(
          [SECRET, SECOND].sort(),
        );
        expect(keys.data.every((s) => s.kind === "api_key")).toBe(true);

        // Paged inside a kind: the second page is the kind's own.
        const first = await ids("?kind=api_key&limit=1");
        expect(first.data).toHaveLength(1);
        expect(first.nextCursor).not.toBeNull();
        const cursor = encodeURIComponent(first.nextCursor ?? "");
        const second = await ids(`?kind=api_key&limit=1&cursor=${cursor}`);
        expect([first.data[0]?.id, second.data[0]?.id].sort()).toEqual(
          [SECRET, SECOND].sort(),
        );
        expect(second.nextCursor).toBeNull();
        // The same cursor under another kind, or none, is refused.
        for (const query of [
          `?kind=llm_key&cursor=${cursor}`,
          `?cursor=${cursor}`,
        ]) {
          const res = await get(`/vaults/${VAULT}/services${query}`);
          expect({ query, status: res.status }).toEqual({ query, status: 400 });
        }
        // An unknown kind, and a kind of the deleted list, are refused.
        for (const [query, status] of [
          ["?kind=oauth", 422],
          ["?kind=app&deleted=true", 400],
        ] as const) {
          const res = await get(`/vaults/${VAULT}/services${query}`);
          expect({ query, status: res.status }).toEqual({ query, status });
        }
      } finally {
        await db.secret.deleteMany({ where: { id: { in: [LLM, SECOND] } } });
      }
    });

    it("another organization's ids answer 404 on every route", async () => {
      for (const path of paths) {
        const res = await get(path, OTHER, OTHER_ORG);
        expect({ path, status: res.status }).toEqual({ path, status: 404 });
      }
      const vaults = (await (
        await get("/vaults", OTHER, OTHER_ORG)
      ).json()) as {
        data: { id: string }[];
      };
      expect(vaults.data.map((v) => v.id)).toEqual([OTHER_VAULT]);
      // The session list narrowed to this organization's vault answers the
      // other organization 404: the same as a vault that names nothing,
      // and never a row.
      const own = await get(sessionsOnVault);
      expect(
        ((await own.json()) as { data: { id: string }[] }).data.map(
          (s) => s.id,
        ),
      ).toEqual([SESSION]);
      const narrowed = await get(sessionsOnVault, OTHER, OTHER_ORG);
      expect(narrowed.status).toBe(404);
      const nothing = await get(`/agent-sessions?vault=${P}no-such-vault`);
      expect(nothing.status).toBe(404);
      expect(await narrowed.json()).toEqual(await nothing.json());
    });

    it("a service's connect fields answer only what its form fills in again, and 404 to another organization", async () => {
      const held = {
        name: "AWS",
        region: "eu-west-2",
        keyId: "AKIA...MPLE",
        accessKeyId: AWS_KEY_ID,
        accountId: "123456789012",
        secretAccessKey: PLANTED,
      };
      await db.appConnection.create({
        data: {
          id: AWS_CONN,
          workspaceId: VAULT,
          provider: "aws",
          credentials: PLANTED,
          metadata: held,
        },
      });
      const own = await get(`/services/${AWS_CONN}/connect-fields`);
      expect(own.status).toBe(200);
      expect(await own.json()).toEqual({
        fields: { accessKeyId: AWS_KEY_ID, region: "eu-west-2" },
      });
      // A key has no form, and an app with no such field answers none.
      for (const id of [SECRET, CONN]) {
        const none = await get(`/services/${id}/connect-fields`);
        expect(await none.json()).toEqual({ fields: {} });
      }
      const theirs = await get(
        `/services/${AWS_CONN}/connect-fields`,
        OTHER,
        OTHER_ORG,
      );
      expect(theirs.status).toBe(404);
      expect(await theirs.text()).not.toContain(AWS_KEY_ID);

      // The organization's own connection: its admin, and nobody else.
      await db.appConnection.create({
        data: {
          id: ORG_CONN,
          organizationId: ORG,
          scope: "organization",
          provider: "aws",
          credentials: PLANTED,
          metadata: held,
        },
      });
      const shared = await get(`/org/connections/${ORG_CONN}/connect-fields`);
      expect(shared.status).toBe(200);
      const text = await shared.text();
      expect(JSON.parse(text)).toEqual({
        fields: { accessKeyId: AWS_KEY_ID, region: "eu-west-2" },
      });
      expect(text).not.toContain(PLANTED);
      for (const [id, user, org] of [
        // Another organization's admin.
        [ORG_CONN, OTHER, OTHER_ORG],
        // A vault's own connection is not the organization's.
        [AWS_CONN, USER, ORG],
        [`${P}no-such-connection`, USER, ORG],
      ] as const) {
        const res = await get(
          `/org/connections/${id}/connect-fields`,
          user,
          org,
        );
        expect({ id, status: res.status }).toEqual({ id, status: 404 });
        expect(await res.text()).not.toContain(AWS_KEY_ID);
      }
      // The vault route does not answer for the organization's connection.
      expect((await get(`/services/${ORG_CONN}/connect-fields`)).status).toBe(
        404,
      );
    });

    it("a vault's answer has no personal field, and the list has no such filter", async () => {
      const one = (await (await get(`/vaults/${VAULT}`)).json()) as Record<
        string,
        unknown
      >;
      expect(one).not.toHaveProperty("personal");
      const listed = async (query = "") =>
        (
          (await (await get(`/vaults${query}`)).json()) as {
            data: Record<string, unknown>[];
          }
        ).data;
      for (const vault of await listed()) {
        expect(vault).not.toHaveProperty("personal");
      }
      // The old filter narrows nothing: both words list the same vaults.
      const all = (await listed()).map((v) => v.id);
      expect(all).toEqual([VAULT]);
      expect((await listed("?personal=true")).map((v) => v.id)).toEqual(all);
      expect((await listed("?personal=false")).map((v) => v.id)).toEqual(all);
    });

    // The sessions page lists every agent session the person can reach,
    // with no vault named, so each row says which vault it is on.
    it("lists agent sessions across the caller's vaults, each with its vault's shown name, and never another organization's", async () => {
      const SLUG_VAULT = `${P}v-slug`;
      const SLUG_SESSION = `${P}a-slug`;
      const FOREIGN_SESSION = `${P}a-foreign`;
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      // No name: the vault is shown by its slug, as the vaults list does.
      await db.workspace.create({
        data: {
          id: SLUG_VAULT,
          name: null,
          slug: "by-its-slug",
          organizationId: ORG,
          accessProfile: vaultAccessProfileCreate(ORG),
        },
      });
      for (const [id, vaultId, organizationId] of [
        [SLUG_SESSION, SLUG_VAULT, ORG],
        [FOREIGN_SESSION, OTHER_VAULT, OTHER_ORG],
      ] as const) {
        await db.agentSession.create({
          data: {
            id,
            organizationId,
            vaultId,
            name: id,
            tokenId: `${id}-token`,
            secretHash: `${id}-hash`,
            startedVia: "dashboard",
          },
        });
      }
      const { agentSessionSummarySchema, agentSessionSchema } =
        await import("./agent-sessions.js");
      const page = agentSessionSummarySchema
        .array()
        .parse((await (await get("/agent-sessions")).json()).data);
      expect(page.every((a) => a.vault.id === a.vaultId)).toBe(true);
      expect(Object.fromEntries(page.map((a) => [a.id, a.vault]))).toEqual({
        // Rows written with no colour answer the first of the six.
        [SESSION]: { id: VAULT, name: VAULT, logoUrl: null, color: "navy" },
        [SLUG_SESSION]: {
          id: SLUG_VAULT,
          name: "by-its-slug",
          logoUrl: null,
          color: "navy",
        },
      });

      // One session's own read names its vault the same way.
      const one = agentSessionSchema.parse(
        await (await get(`/agent-sessions/${SLUG_SESSION}`)).json(),
      );
      expect(one.vault).toEqual({
        id: SLUG_VAULT,
        name: "by-its-slug",
        logoUrl: null,
        color: "navy",
      });

      // The other organization sees its own session only, on its own vault.
      const foreign = agentSessionSummarySchema
        .array()
        .parse(
          (await (await get("/agent-sessions", OTHER, OTHER_ORG)).json()).data,
        );
      expect(foreign.map((a) => [a.id, a.vault.name])).toEqual([
        [FOREIGN_SESSION, OTHER_VAULT],
      ]);
      expect((await get(`/agent-sessions/${FOREIGN_SESSION}`)).status).toBe(
        404,
      );
    });

    // In the public build no setting limits apps: a vault named or not,
    // every app is available. A vault of another organization is 404. (An
    // organization that limits its apps is in the private suite.)
    it("the app list says every app is available to a vault, and 404 for another organization's", async () => {
      const res = await get(`/apps?vault=${VAULT}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { available: boolean }[] };
      expect(body.data.length).toBeGreaterThan(0);
      expect(body.data.every((app) => app.available)).toBe(true);
      const foreign = await get(`/apps?vault=${OTHER_VAULT}`);
      expect(foreign.status).toBe(404);
      expect(await foreign.text()).not.toContain("github");
    });

    // The app list is the same for everyone but for one word: whether an
    // OAuth app has an OAuth app to sign in with. That word is read from
    // the caller's organization only.
    it("the app list reads the caller's own OAuth apps, never another organization's", async () => {
      // GitLab has no server-side OAuth app, so only an organization's own
      // can make it ready.
      await db.appConfig.create({
        data: {
          scope: "organization",
          organizationId: OTHER_ORG,
          provider: "gitlab",
          enabled: true,
          credentials: PLANTED,
          settings: { clientId: PLANTED },
        },
      });
      const gitlab = async (user: string, org: string) => {
        const res = await get("/apps", user, org);
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).not.toContain(PLANTED);
        const body = JSON.parse(text) as {
          data: { id: string; setup: string }[];
          nextCursor: string | null;
        };
        expect(body.nextCursor).toBeNull();
        return body.data.find((app) => app.id === "gitlab")?.setup;
      };
      // Positive control: the organization that owns the row sees it.
      expect(await gitlab(OTHER, OTHER_ORG)).toBe("ready");
      expect(await gitlab(USER, ORG)).toBe("needs_setup");
      // A member of one organization naming the other is refused, not
      // served: the organization header only counts for an active member.
      const stranger = await get("/apps", USER, OTHER_ORG);
      expect(stranger.status).toBe(401);
      expect(await stranger.text()).not.toContain("gitlab");

      // A row that could not sign anyone in does not count: switched off,
      // or saved without its secret.
      await db.appConfig.updateMany({
        where: { organizationId: OTHER_ORG, provider: "gitlab" },
        data: { enabled: false },
      });
      expect(await gitlab(OTHER, OTHER_ORG)).toBe("needs_setup");
      await db.appConfig.updateMany({
        where: { organizationId: OTHER_ORG, provider: "gitlab" },
        data: { enabled: true, credentials: null },
      });
      expect(await gitlab(OTHER, OTHER_ORG)).toBe("needs_setup");
    });

    // The public build's copy of the search proof. Sharing and role checks
    // are in the private suite.
    it("a search stays in the caller's organization, and % is text", async () => {
      const found = async (q: string, user = USER, org = ORG) =>
        (
          (await (await get(`/vaults?q=${q}`, user, org)).json()) as {
            data: { id: string }[];
          }
        ).data.map((v) => v.id);
      // Both vaults are named with the same prefix: each side finds its own.
      expect(await found(P)).toEqual([VAULT]);
      expect(await found(P, OTHER, OTHER_ORG)).toEqual([OTHER_VAULT]);
      expect(await found(P.toUpperCase())).toEqual([VAULT]);
      // The other organization's vault, by its whole name: nothing.
      expect(await found(OTHER_VAULT)).toEqual([]);
      // Wildcards match nothing here: no name holds a % or a _.
      expect(await found("%25")).toEqual([]);
      expect(await found("_")).toEqual([]);
    });

    it("a search finds a vault by an app connection's shown name", async () => {
      const found = async (q: string, user = USER, org = ORG) =>
        (
          (await (await get(`/vaults?q=${q}`, user, org)).json()) as {
            data: { id: string }[];
          }
        ).data.map((v) => v.id);
      // No label: the connection reads as its app's name, any case.
      expect(await found("GitHub")).toEqual([VAULT]);
      expect(await found("github", OTHER, OTHER_ORG)).toEqual([]);
      // A label is the name it shows, so it is what a search matches.
      await db.appConnection.update({
        where: { id: CONN },
        data: { label: "octo-work" },
      });
      try {
        expect(await found("OCTO")).toEqual([VAULT]);
        expect(await found("github")).toEqual([]);
        // A deleted connection finds nothing.
        await db.appConnection.update({
          where: { id: CONN },
          data: { deletedAt: new Date() },
        });
        expect(await found("octo")).toEqual([]);
      } finally {
        await db.appConnection.update({
          where: { id: CONN },
          data: { label: null, deletedAt: null },
        });
      }
    });

    it("lists vaults oldest first, over two pages, and refuses a newest-first cursor", async () => {
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      // A second vault, made after the first: it comes second.
      const later = `${P}v-later`;
      await db.workspace.create({
        data: {
          id: later,
          name: later,
          organizationId: ORG,
          createdAt: new Date(Date.now() + 60_000),
          accessProfile: vaultAccessProfileCreate(ORG),
        },
      });
      type Page = { data: { id: string }[]; nextCursor: string | null };
      const one = (await (await get("/vaults?limit=1")).json()) as Page;
      expect(one.data.map((v) => v.id)).toEqual([VAULT]);
      expect(one.nextCursor).not.toBeNull();
      const two = (await (
        await get(`/vaults?limit=1&cursor=${one.nextCursor}`)
      ).json()) as Page;
      expect(two.data.map((v) => v.id)).toEqual([later]);
      expect(two.nextCursor).toBeNull();
      // A cursor bound to the old order (no `order` filter) is a 400.
      const { encodeCursor } = await import("./cursor.js");
      const old = encodeCursor(
        { list: "vaults", organizationId: ORG, filters: {} },
        { createdAt: new Date(), id: VAULT },
      );
      expect((await get(`/vaults?limit=1&cursor=${old}`)).status).toBe(400);
    });

    it("a vault answers its services' newest use, and a deleted service's use does not count", async () => {
      const lastUsed = async () => {
        const one = (await (await get(`/vaults/${VAULT}`)).json()) as {
          lastUsedAt: string | null;
        };
        const list = (await (await get("/vaults")).json()) as {
          data: { id: string; lastUsedAt: string | null }[];
        };
        expect(list.data.find((v) => v.id === VAULT)?.lastUsedAt).toBe(
          one.lastUsedAt,
        );
        return one.lastUsedAt;
      };
      // Control: no service used yet.
      expect(await lastUsed()).toBeNull();

      const key = new Date("2026-11-20T08:00:00.000Z");
      const app = new Date("2026-11-21T09:00:00.000Z");
      const later = new Date("2026-11-25T10:00:00.000Z");
      await db.secret.update({
        where: { id: SECRET },
        data: { lastUsedAt: key },
      });
      expect(await lastUsed()).toBe(key.toISOString());
      await db.appConnection.update({
        where: { id: CONN },
        data: { lastUsedAt: app },
      });
      expect(await lastUsed()).toBe(app.toISOString());

      // The newest use is on a deleted key: the app's use stays the answer.
      await db.secret.update({
        where: { id: SECRET },
        data: { lastUsedAt: later, deletedAt: new Date() },
      });
      expect(await lastUsed()).toBe(app.toISOString());

      // A gateway request through the vault that names no service still uses
      // the vault.
      const request = new Date("2026-11-26T11:00:00.000Z");
      await db.requestLog.create({
        data: {
          workspaceId: VAULT,
          agentSessionId: SESSION,
          method: "GET",
          host: "api.example.com",
          path: "/",
          provider: "api.example.com",
          status: 200,
          latencyMs: 1,
          injectionCount: 0,
          createdAt: request,
        },
      });
      expect(await lastUsed()).toBe(request.toISOString());
      // The other organization's vault is untouched by any of it.
      const other = (await (
        await get(`/vaults/${OTHER_VAULT}`, OTHER, OTHER_ORG)
      ).json()) as { lastUsedAt: string | null };
      expect(other.lastUsedAt).toBeNull();
    });

    it("a key answers how it is sent from its config, and no planted value reaches it", async () => {
      const { serviceDetailsSchema } = await import("./services.js");
      const read = async (id: string) => {
        const res = await get(`/services/${id}`);
        const text = await res.text();
        expect(text).not.toContain(PLANTED);
        expect(text).not.toContain("PLANTED");
        return serviceDetailsSchema.parse(JSON.parse(text));
      };
      // The seed's format is the planted value itself: dots only.
      expect((await read(SECRET)).sentAs).toBe("x-key: ••••");

      await db.secret.update({
        where: { id: SECRET },
        data: {
          injectionConfig: {
            headerName: "Authorization",
            valueFormat: "Bearer {value}",
          },
        },
      });
      expect((await read(SECRET)).sentAs).toBe("Authorization: Bearer ••••");

      await db.secret.update({
        where: { id: SECRET },
        data: { injectionConfig: { pathTemplate: `/bot${PLANTED}/{value}` } },
      });
      expect((await read(SECRET)).sentAs).toBe("In the URL path");

      // Control: an app has no line, and its planted metadata stays out.
      expect((await read(CONN)).sentAs).toBeNull();

      // An app says which key it holds once its connection records one,
      // masked as it is stored. A key never does.
      expect((await read(CONN)).keyId).toBeNull();
      expect((await read(SECRET)).keyId).toBeNull();
      await db.appConnection.update({
        where: { id: CONN },
        data: {
          metadata: {
            token: PLANTED,
            keyId: "AKIA...MPLE",
            accountId: "123456789012",
            iamUser: "dana",
          },
        },
      });
      expect(await read(CONN)).toMatchObject({
        keyId: "AKIA...MPLE",
        keyAccount: "123456789012",
        keyUser: "dana",
      });

      // An app that is signed in to has no page for a key's permissions. For
      // one whose keys are asked, whose key it is names the page, in the
      // list's row as in its own read.
      expect((await read(CONN)).keyPermissions).toBeNull();
      await db.appConnection.update({
        where: { id: CONN },
        data: { provider: "aws" },
      });
      const keyPermissions = {
        page: "https://console.aws.amazon.com/iam/home#/users/details/dana?section=permissions",
        linkText: null,
        change: null,
      };
      expect((await read(CONN)).keyPermissions).toEqual(keyPermissions);
      const list = await (
        await get(`/vaults/${VAULT}/services?kind=app`)
      ).text();
      expect(list).not.toContain(PLANTED);
      expect(JSON.parse(list).data).toMatchObject([
        { id: CONN, keyPermissions },
      ]);
      await db.appConnection.update({
        where: { id: CONN },
        data: { provider: "github", metadata: { token: PLANTED } },
      });
    });

    it("a key answers who added it, and nobody once they left the organization", async () => {
      const { serviceDetailsSchema } = await import("./services.js");
      const addedBy = async () =>
        serviceDetailsSchema.parse(
          await (await get(`/services/${SECRET}`)).json(),
        ).addedBy;
      // Control: a key from before versions names nobody.
      expect(await addedBy()).toBeNull();

      await db.user.update({ where: { id: USER }, data: { name: "Maya R." } });
      await db.serviceVersion.create({
        data: {
          organizationId: ORG,
          secretId: SECRET,
          version: 1,
          config: {},
          createdByUserId: USER,
        },
      });
      expect(await addedBy()).toEqual({ name: "Maya R." });

      // Added by someone of the other organization: not a member here, so
      // their name does not cross over.
      await db.serviceVersion.updateMany({
        where: { secretId: SECRET },
        data: { createdByUserId: OTHER },
      });
      expect(await addedBy()).toBeNull();

      // Someone else added it, then left the organization: null again.
      const ADDER = `${P}adder`;
      await db.user.create({
        data: {
          id: ADDER,
          email: `${ADDER}@example.com`,
          externalAuthId: `${ADDER}-auth`,
          name: "Ari L.",
        },
      });
      await db.organizationMember.create({
        data: {
          organizationId: ORG,
          userId: ADDER,
          userEmail: `${ADDER}@example.com`,
          role: "member",
        },
      });
      await db.serviceVersion.updateMany({
        where: { secretId: SECRET },
        data: { createdByUserId: ADDER },
      });
      expect(await addedBy()).toEqual({ name: "Ari L." });
      // No name: "A member", never the email, whoever reads it.
      await db.user.update({ where: { id: ADDER }, data: { name: null } });
      const res = await get(`/services/${SECRET}`);
      const text = await res.text();
      expect(text).not.toContain("@example.com");
      expect(serviceDetailsSchema.parse(JSON.parse(text)).addedBy).toEqual({
        name: "A member",
      });
      await db.user.update({ where: { id: ADDER }, data: { name: "   " } });
      expect(await addedBy()).toEqual({ name: "A member" });
      await db.organizationMember.updateMany({
        where: { organizationId: ORG, userId: ADDER },
        data: { status: "suspended" },
      });
      expect(await addedBy()).toBeNull();
      await db.organizationMember.deleteMany({
        where: { organizationId: ORG, userId: ADDER },
      });
      expect(await addedBy()).toBeNull();
      await db.serviceVersion.deleteMany({ where: { secretId: SECRET } });
      await db.user.delete({ where: { id: ADDER } });
    });
  },
);
