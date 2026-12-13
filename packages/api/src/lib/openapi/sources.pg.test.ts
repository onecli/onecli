// No edition pin: it runs in both CI lanes. A stand-in access check (any
// member may use any vault of their organization) keeps one law in both.
// The build's own check is private, with its own suite.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * `GET /v2/vaults/{id}/sources` in the public build, on REAL PostgreSQL: no
 * access checker, so every member uses every vault of their organization.
 * What must hold in every build: a caller reads the sources of a vault of
 * their organization and of no other, and no answer carries the pairing
 * data. Who may use which vault inside an organization is in the private
 * suite.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "v2src-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const OWNER = `${P}owner`;
const MEMBER = `${P}member`;
const OTHER = `${P}other`;
const USERS = [OWNER, MEMBER, OTHER];
const V1 = `${P}v1`;
const V2 = `${P}v2`;
/** A vault with nothing paired. */
const V3 = `${P}v3`;
const OV = `${P}ov`;
const VAULTS = [V1, V2, V3, OV];
const PLANTED = "PLANTED-VALUE-sources-3c9a41-do-not-leak";

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

interface Row {
  id: string;
  provider: string;
  name: string | null;
  status: string;
  lastConnectedAt: string | null;
  createdAt: string;
}
interface Page {
  data: Row[];
  nextCursor: string | null;
}

const get = (vault: string, query = "", user = OWNER, org = ORG) =>
  app.request(`/v2/vaults/${vault}/sources${query}`, {
    headers: { authorization: `Bearer s-${user}`, "x-organization-id": org },
  });

const page = async (
  vault: string,
  query = "",
  user = OWNER,
  org = ORG,
): Promise<Page> => {
  const res = await get(vault, query, user, org);
  expect({ vault, query, status: res.status }).toEqual({
    vault,
    query,
    status: 200,
  });
  return (await res.json()) as Page;
};

const ids = async (vault: string, query = "", user = OWNER, org = ORG) =>
  (await page(vault, query, user, org)).data.map((row) => row.id);

const S = (n: number) => `${P}source-${n}`;

/** One paired source. `n` orders them: a higher `n` is newer. */
const source = (n: number, vault: string, provider: string) => ({
  id: S(n),
  workspaceId: vault,
  provider,
  name: n === 2 ? null : `source ${n}`,
  status: n === 2 ? "pending" : "paired",
  // Never answered: the sealed pairing lives here.
  connectionData: { encrypted: PLANTED, session: PLANTED },
  lastConnectedAt: n === 2 ? null : new Date(Date.UTC(2026, 1, 1, 0, n)),
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)),
});

describe.skipIf(!PROOF_URL)(
  "GET /v2/vaults/{id}/sources (real PostgreSQL)",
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
            return USERS.includes(user)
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
            appFilter: { getAvailableProviders: async () => null },
          },
        },
      );
    }, 120_000);

    const clean = async () => {
      await db.vaultConnection.deleteMany({
        where: { workspaceId: { in: VAULTS } },
      });
      await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
      await db.auditLog.deleteMany({ where: { userId: { in: USERS } } });
      await db.organizationMember.deleteMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      });
      await db.user.deleteMany({ where: { id: { in: USERS } } });
      await db.organization.deleteMany({
        where: { id: { in: [ORG, OTHER_ORG] } },
      });
    };

    beforeEach(async () => {
      await clean();
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      for (const org of [ORG, OTHER_ORG]) {
        await db.organization.create({
          data: { id: org, name: org, slug: `${org}-slug` },
        });
      }
      for (const [user, org, role] of [
        [OWNER, ORG, "owner"],
        [MEMBER, ORG, "member"],
        [OTHER, OTHER_ORG, "owner"],
      ] as const) {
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
            role,
          },
        });
      }
      for (const [id, org] of [
        [V1, ORG],
        [V2, ORG],
        [V3, ORG],
        [OV, OTHER_ORG],
      ] as const) {
        await db.workspace.create({
          data: {
            id,
            name: id,
            organizationId: org,
            accessProfile: vaultAccessProfileCreate(org),
          },
        });
      }
      await db.vaultConnection.createMany({
        data: [
          source(1, V1, "bitwarden"),
          source(2, V1, "onepassword"),
          source(3, V1, "another-manager"),
          source(4, V2, "bitwarden"),
          source(5, OV, "bitwarden"),
        ],
      });
    });

    afterAll(async () => {
      if (db) await clean();
      await db?.$disconnect();
    });

    it("answers one vault's sources, newest first", async () => {
      expect(await ids(V1)).toEqual([S(3), S(2), S(1)]);
      expect(await ids(V1, "", MEMBER)).toEqual([S(3), S(2), S(1)]);
      expect(await ids(V2)).toEqual([S(4)]);
      // Nothing paired: an empty page, not an error.
      expect(await page(V3)).toEqual({ data: [], nextCursor: null });
      // The other organization reads its own, and nothing of this one.
      expect(await ids(OV, "", OTHER, OTHER_ORG)).toEqual([S(5)]);
    });

    it("a row says what is paired, and holds no pairing data", async () => {
      const res = await get(V1);
      const text = await res.text();
      expect(text).not.toContain(PLANTED);
      expect(text).not.toContain("encrypted");
      const body = JSON.parse(text) as Page;
      expect(body.data).toEqual([
        {
          id: S(3),
          provider: "another-manager",
          name: "source 3",
          status: "paired",
          // A provider the build does not know cannot be listed.
          sessionsCanList: false,
          lastConnectedAt: "2026-02-01T00:03:00.000Z",
          createdAt: "2026-01-01T00:03:00.000Z",
        },
        // Never connected, and the manager gave no name: null, not a guess.
        {
          id: S(2),
          provider: "onepassword",
          name: null,
          status: "pending",
          // Read through keys that point at it, never listed.
          sessionsCanList: false,
          lastConnectedAt: null,
          createdAt: "2026-01-01T00:02:00.000Z",
        },
        {
          id: S(1),
          provider: "bitwarden",
          name: "source 1",
          status: "paired",
          sessionsCanList: true,
          lastConnectedAt: "2026-02-01T00:01:00.000Z",
          createdAt: "2026-01-01T00:01:00.000Z",
        },
      ]);
      // Always there, true or false: a client reads a missing field as
      // unknown.
      for (const row of body.data) {
        expect(
          typeof (row as { sessionsCanList?: unknown }).sessionsCanList,
        ).toBe("boolean");
      }
    });

    it("another organization's vault answers as a vault that does not exist", async () => {
      const unknown = await get(`${P}no-such-vault`);
      expect(unknown.status).toBe(404);
      const unknownBody = (await unknown.json()) as {
        error: { code: string; message: string };
      };
      for (const [vault, user, org] of [
        [OV, OWNER, ORG],
        [OV, MEMBER, ORG],
        [V1, OTHER, OTHER_ORG],
      ] as const) {
        const res = await get(vault, "", user, org);
        expect({ vault, user, status: res.status }).toEqual({
          vault,
          user,
          status: 404,
        });
        const text = await res.text();
        expect(text).not.toContain(P + "source");
        const body = JSON.parse(text) as typeof unknownBody;
        expect(body.error.code).toBe(unknownBody.error.code);
        expect(body.error.message).toBe(unknownBody.error.message);
      }
    });

    it("pages with a cursor: every row once, in order", async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let calls = 0;
      do {
        const query: string = cursor
          ? `?limit=2&cursor=${encodeURIComponent(cursor)}`
          : "?limit=2";
        const body: Page = await page(V1, query);
        seen.push(...body.data.map((row) => row.id));
        cursor = body.nextCursor;
        calls += 1;
      } while (cursor && calls < 5);
      expect(seen).toEqual([S(3), S(2), S(1)]);
      expect(calls).toBe(2);
      // A full last page still ends: no cursor that leads to an empty page.
      expect((await page(V1, "?limit=3")).nextCursor).toBeNull();
    });

    it("a cursor only continues the list it came from", async () => {
      const first = await page(V1, "?limit=1");
      const cursor = encodeURIComponent(first.nextCursor ?? "");
      expect(first.nextCursor).not.toBeNull();
      // The same list goes on.
      expect(await ids(V1, `?limit=1&cursor=${cursor}`)).toEqual([S(2)]);
      // Another vault, another organization, or a changed byte: refused.
      for (const [vault, query, user, org] of [
        [V2, `?limit=1&cursor=${cursor}`, OWNER, ORG],
        [OV, `?limit=1&cursor=${cursor}`, OTHER, OTHER_ORG],
        [V1, `?limit=1&cursor=${cursor}x`, OWNER, ORG],
      ] as const) {
        const res = await get(vault, query, user, org);
        expect({ vault, status: res.status }).toEqual({ vault, status: 400 });
      }
      for (const query of ["?limit=0", "?limit=101"]) {
        expect((await get(V1, query)).status).toBe(422);
      }
    });

    it("needs a signed-in member of the organization named", async () => {
      const anonymous = await app.request(`/v2/vaults/${V1}/sources`);
      expect(anonymous.status).toBe(401);
      const stranger = await get(V1, "", OWNER, OTHER_ORG);
      expect(stranger.status).toBe(401);
      expect(await stranger.text()).not.toContain(P + "source");
      // A suspended member reads nothing.
      await db.organizationMember.updateMany({
        where: { organizationId: ORG, userId: MEMBER },
        data: { status: "suspended" },
      });
      const suspended = await get(V1, "", MEMBER);
      expect(suspended.status).not.toBe(200);
      expect(await suspended.text()).not.toContain(P + "source");
    });

    it("a caller pinned to one vault reads that vault's sources only", async () => {
      const { listVaultSources } =
        await import("../../services/external-source-service.js");
      const { pageArgs } = await import("./cursor.js");
      const slice = pageArgs(
        { limit: 50 },
        { list: "vault_sources", organizationId: ORG },
      );
      const pinned = {
        userId: OWNER,
        organizationId: ORG,
        scope: "workspace",
        workspaceId: V2,
      } as const;
      const rows = await listVaultSources(pinned, V2, slice);
      expect(rows.map((row) => row.id)).toEqual([S(4)]);
      await expect(listVaultSources(pinned, V1, slice)).rejects.toThrow(
        "You cannot use this vault.",
      );
    });

    it("the query itself names the vault and the organization", async () => {
      const { listVaultSources } =
        await import("../../services/external-source-service.js");
      const { pageArgs } = await import("./cursor.js");
      // A caller whose organization is not the vault's: refused before
      // any source is read, whatever the vault id.
      const foreign = {
        userId: OTHER,
        organizationId: OTHER_ORG,
        scope: "organization",
      } as const;
      const slice = pageArgs(
        { limit: 50 },
        { list: "vault_sources", organizationId: OTHER_ORG },
      );
      await expect(listVaultSources(foreign, V1, slice)).rejects.toThrow(
        "Vault not found.",
      );
    });

    it("has no write: pairing stays on the gateway", async () => {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        for (const path of [
          `/v2/vaults/${V1}/sources`,
          `/v2/vaults/${V1}/sources/${S(1)}`,
        ]) {
          const res = await app.request(path, {
            method,
            headers: {
              authorization: `Bearer s-${OWNER}`,
              "x-organization-id": ORG,
              "content-type": "application/json",
            },
            body: method === "DELETE" ? undefined : "{}",
          });
          expect({ method, path, status: res.status }).toEqual({
            method,
            path,
            status: 404,
          });
        }
      }
      expect(
        await db.vaultConnection.count({ where: { workspaceId: V1 } }),
      ).toBe(3);
    });
  },
);
