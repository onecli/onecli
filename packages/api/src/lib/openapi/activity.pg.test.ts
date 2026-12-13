// No edition pin: it runs in both CI lanes. A stand-in access check (any
// member may use any vault of their organization) keeps one law in both.
// The build's own check is private, with its own suite.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * `GET /v2/activity` in the public build, on REAL PostgreSQL: no access
 * checker, so every member uses every vault of their organization. What
 * must hold in every build: a caller reads the log of their organization's
 * vaults and no other, and no answer carries anything but what the request
 * was. Who may use which vault inside an organization is in the private
 * suite.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "v2act-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const OWNER = `${P}owner`;
const MEMBER = `${P}member`;
const OTHER = `${P}other`;
const USERS = [OWNER, MEMBER, OTHER];
const V1 = `${P}v1`;
const V2 = `${P}v2`;
const OV = `${P}ov`;
const VAULTS = [V1, V2, OV];
const A1 = `${P}a1`;
const A2 = `${P}a2`;
const OA = `${P}oa`;
const PLANTED = "PLANTED-VALUE-activity-7f1e2d-do-not-leak";

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

interface Row {
  id: string;
  createdAt: string;
  vaultId: string;
  sessionId: string;
  sessionName: string | null;
  method: string;
  host: string;
  path: string;
  provider: string;
  status: number;
  latencyMs: number;
  result: string | null;
  serviceIds: string[];
}
interface Page {
  data: Row[];
  nextCursor: string | null;
}

const get = (query = "", user = OWNER, org = ORG) =>
  app.request(`/v2/activity${query}`, {
    headers: { authorization: `Bearer s-${user}`, "x-organization-id": org },
  });

const page = async (query = "", user = OWNER, org = ORG): Promise<Page> => {
  const res = await get(query, user, org);
  expect({ query, status: res.status }).toEqual({ query, status: 200 });
  return (await res.json()) as Page;
};

const ids = async (query = "", user = OWNER, org = ORG) =>
  (await page(query, user, org)).data.map((row) => row.id);

/** One log row. `n` orders them: a higher `n` is newer. */
const log = (
  n: number,
  vault: string,
  session: string,
  decision: string | null,
) => ({
  id: `${P}log-${String(n).padStart(2, "0")}`,
  workspaceId: vault,
  agentSessionId: session,
  method: "POST",
  host: "api.example.com",
  path: `/things/${n}`,
  provider: "example",
  status: decision === "blocked" ? 403 : 200,
  latencyMs: 10 + n,
  injectionCount: 1,
  decision,
  serviceIds: [`${P}service-${n}`],
  // Never answered: a rule's name and who approved live here.
  extraData: { matched_rule_name: PLANTED, approved_by: PLANTED },
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)),
});

const L = (n: number) => `${P}log-${String(n).padStart(2, "0")}`;

describe.skipIf(!PROOF_URL)("GET /v2/activity (real PostgreSQL)", () => {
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
  });

  const clean = async () => {
    await db.requestLog.deleteMany({
      where: { workspaceId: { in: VAULTS } },
    });
    // Deleting a vault deletes its agent sessions with it.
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
    for (const [id, vault, org] of [
      [A1, V1, ORG],
      [A2, V2, ORG],
      [OA, OV, OTHER_ORG],
    ] as const) {
      await db.agentSession.create({
        data: {
          id,
          organizationId: org,
          vaultId: vault,
          name: `bot-${id}`,
          tokenId: `${id}-token`,
          secretHash: `${id}-hash`,
          startedVia: "dashboard",
        },
      });
    }
    await db.requestLog.createMany({
      data: [
        log(1, V1, A1, "allowed"),
        log(2, V1, A1, "blocked"),
        log(3, V2, A2, "allowed"),
        log(4, V1, A1, null),
        log(5, V2, A2, "approval"),
        log(6, OV, OA, "allowed"),
        log(7, V1, A1, "rate_limited"),
        // A row that names this organization's session on the other
        // organization's vault: the vault decides, never the session.
        log(8, OV, A1, "allowed"),
      ],
    });
  });

  afterAll(async () => {
    if (db) await clean();
    await db?.$disconnect();
  });

  it("answers the log of the caller's organization, newest first", async () => {
    const own = [L(7), L(5), L(4), L(3), L(2), L(1)];
    expect(await ids()).toEqual(own);
    expect(await ids("", MEMBER)).toEqual(own);
    // The other organization reads its own, and nothing of this one.
    expect(await ids("", OTHER, OTHER_ORG)).toEqual([L(8), L(6)]);
  });

  it("a row says what the request was, and holds no value", async () => {
    const res = await get();
    const text = await res.text();
    expect(text).not.toContain(PLANTED);
    expect(text).not.toContain("aoc_");
    const body = JSON.parse(text) as Page;
    expect(body.data[0]).toEqual({
      id: L(7),
      createdAt: "2026-01-01T00:07:00.000Z",
      vaultId: V1,
      sessionId: A1,
      sessionName: `bot-${A1}`,
      method: "POST",
      host: "api.example.com",
      path: "/things/7",
      provider: "example",
      status: 200,
      latencyMs: 17,
      result: "rate_limited",
      serviceIds: [`${P}service-7`],
      // No such service exists, so it has no name: left out.
      services: [],
    });
    // A row older than the result column answers null, not a guess.
    expect(body.data.find((row) => row.id === L(4))?.result).toBeNull();
    // The other organization's row names a session of this organization:
    // its name is not read across the fence.
    const other = await page("", OTHER, OTHER_ORG);
    expect(other.data.map((row) => [row.id, row.sessionName])).toEqual([
      [L(8), null],
      [L(6), `bot-${OA}`],
    ]);
  });

  it("?vault= is checked like reading that vault", async () => {
    expect(await ids(`?vault=${V2}`)).toEqual([L(5), L(3)]);
    expect(await ids(`?vault=${V1}`, MEMBER)).toEqual([L(7), L(4), L(2), L(1)]);
    // Another organization's vault: as if it did not exist.
    for (const user of [OWNER, MEMBER]) {
      const missing = await get(`?vault=${OV}`, user);
      expect(missing.status).toBe(404);
      expect(await missing.text()).not.toContain(P + "log");
    }
  });

  it("?session= narrows inside the caller's vaults only", async () => {
    expect(await ids(`?session=${A2}`)).toEqual([L(5), L(3)]);
    // Another organization's session: nothing.
    expect(await ids(`?session=${OA}`)).toEqual([]);
    // This organization's session named on the other one's vault: the row
    // stays with that vault's organization.
    expect(await ids(`?session=${A1}`)).toEqual([L(7), L(4), L(2), L(1)]);
    expect(await ids(`?session=${A1}`, OTHER, OTHER_ORG)).toEqual([L(8)]);
  });

  it("filters by result and by time, ends included", async () => {
    expect(await ids("?result=allowed")).toEqual([L(3), L(1)]);
    expect(await ids("?result=blocked")).toEqual([L(2)]);
    expect(await ids("?result=approval")).toEqual([L(5)]);
    expect(await ids("?result=rate_limited")).toEqual([L(7)]);
    const from = encodeURIComponent("2026-01-01T00:03:00.000Z");
    const to = encodeURIComponent("2026-01-01T00:05:00.000Z");
    expect(await ids(`?from=${from}&to=${to}`)).toEqual([L(5), L(4), L(3)]);
    expect(await ids(`?from=${to}`)).toEqual([L(7), L(5)]);
    expect(await ids(`?to=${from}`)).toEqual([L(3), L(2), L(1)]);
    // An offset is read as the same instant.
    const offset = encodeURIComponent("2026-01-01T02:05:00+02:00");
    expect(await ids(`?from=${offset}`)).toEqual([L(7), L(5)]);
  });

  it("refuses a filter it does not know", async () => {
    for (const query of [
      "?result=denied",
      "?from=yesterday",
      "?to=2026-01-01",
      "?limit=0",
      "?limit=101",
    ]) {
      const res = await get(query);
      expect({ query, status: res.status }).toEqual({ query, status: 422 });
    }
  });

  it("pages with a cursor: every row once, in order", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let calls = 0;
    do {
      const query: string = cursor
        ? `?limit=4&cursor=${encodeURIComponent(cursor)}`
        : "?limit=4";
      const body: Page = await page(query);
      seen.push(...body.data.map((row) => row.id));
      cursor = body.nextCursor;
      calls += 1;
    } while (cursor && calls < 5);
    expect(seen).toEqual([L(7), L(5), L(4), L(3), L(2), L(1)]);
    expect(calls).toBe(2);
    // A full last page still ends: no cursor that leads to an empty page.
    expect((await page("?limit=6")).nextCursor).toBeNull();
  });

  it("a cursor only continues the list it came from", async () => {
    const first = await page("?limit=1");
    const cursor = encodeURIComponent(first.nextCursor ?? "");
    expect(first.nextCursor).not.toBeNull();
    // The same list goes on.
    expect(await ids(`?limit=1&cursor=${cursor}`)).toEqual([L(5)]);
    // Other filters, another organization, or a changed byte: refused.
    for (const [query, user, org] of [
      [`?limit=1&vault=${V1}&cursor=${cursor}`, OWNER, ORG],
      [`?limit=1&result=allowed&cursor=${cursor}`, OWNER, ORG],
      [`?limit=1&cursor=${cursor}`, OTHER, OTHER_ORG],
      [`?limit=1&cursor=${cursor}x`, OWNER, ORG],
    ] as const) {
      const res = await get(query, user, org);
      expect({ query, status: res.status }).toEqual({ query, status: 400 });
    }
  });

  it("needs a signed-in member of the organization named", async () => {
    const anonymous = await app.request("/v2/activity");
    expect(anonymous.status).toBe(401);
    const stranger = await get("", OWNER, OTHER_ORG);
    expect(stranger.status).toBe(401);
    expect(await stranger.text()).not.toContain(P + "log");
    // A suspended member reads nothing.
    await db.organizationMember.updateMany({
      where: { organizationId: ORG, userId: MEMBER },
      data: { status: "suspended" },
    });
    const suspended = await get("", MEMBER);
    expect(suspended.status).not.toBe(200);
    expect(await suspended.text()).not.toContain(P + "log");
  });

  it("a caller pinned to one vault reads that vault's log only", async () => {
    const { listActivity } =
      await import("../../services/vault-activity-service.js");
    const { pageArgs } = await import("./cursor.js");
    const slice = pageArgs(
      { limit: 50 },
      { list: "activity", organizationId: ORG },
    );
    const pinned = {
      userId: OWNER,
      organizationId: ORG,
      scope: "workspace",
      workspaceId: V2,
    } as const;
    const rows = await listActivity(pinned, {}, slice);
    expect(rows.map((row) => row.id)).toEqual([L(5), L(3)]);
    await expect(listActivity(pinned, { vaultId: V1 }, slice)).rejects.toThrow(
      "You cannot use this vault.",
    );
  });
});
