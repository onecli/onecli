// No edition pin: it runs in both CI lanes. A stand-in access check (any
// member may use any vault of their organization) keeps one law in both.
// The build's own check is private, with its own suite.
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * `GET /v2/usage` in the public build, on REAL PostgreSQL: no access
 * checker, so every member uses every vault of their organization. What
 * must hold in every build: the counts are of the caller's organization's
 * vaults and no other, a day starts at midnight UTC, and the build's extra
 * counts are asked for those vaults only.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "v2use-";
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

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let hooks: typeof import("../../providers/hooks/usage-extra-counts.js");

interface Usage {
  days: number;
  total: number;
  byDay: {
    date: string;
    count: number;
    byResult: { allowed: number; approval: number; blocked: number };
  }[];
  byVault: { vaultId: string; count: number }[];
  byAgent: { agentId: string; agentName: string | null; count: number }[];
  byResult: { result: string | null; count: number }[];
  byItem: { itemId: string; name: string; count: number }[];
  extra: Record<string, number>;
}

const get = (query = "", user = OWNER, org = ORG) =>
  app.request(`/v2/usage${query}`, {
    headers: { authorization: `Bearer s-${user}`, "x-organization-id": org },
  });

const usage = async (query = "", user = OWNER, org = ORG): Promise<Usage> => {
  const res = await get(query, user, org);
  expect({ query, status: res.status }).toEqual({ query, status: 200 });
  return (await res.json()) as Usage;
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** The UTC day `ago` days before today, as YYYY-MM-DD. */
const day = (ago: number) =>
  new Date(Date.now() - ago * DAY_MS).toISOString().slice(0, 10);
const FIRST = "T00:00:00.000Z";
/** A day of the answer: its count, then allowed, asked first, blocked. */
const d = (
  ago: number,
  count: number,
  allowed = 0,
  approval = 0,
  blocked = 0,
) => ({
  date: day(ago),
  count,
  byResult: { allowed, approval, blocked },
});
const NOON = "T12:00:00.000Z";
const LAST = "T23:59:59.999Z";

const log = (
  n: number,
  vault: string,
  agent: string,
  decision: string | null,
  at: string,
) => ({
  id: `${P}log-${String(n).padStart(2, "0")}`,
  workspaceId: vault,
  agentId: agent,
  method: "GET",
  host: "api.example.com",
  path: `/things/${n}`,
  provider: "example",
  status: 200,
  latencyMs: 10,
  injectionCount: 1,
  decision,
  createdAt: new Date(at),
});

describe.skipIf(!PROOF_URL)("GET /v2/usage (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    // A test value, in parts so the file holds no key-shaped literal.
    process.env.OAUTH_STATE_SECRET = [
      "pg-proof-cursor-secret",
      "0123456789",
    ].join("-");
    ({ db } = await import("@onecli/db"));
    hooks = await import("../../providers/hooks/usage-extra-counts.js");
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
    await db.agent.deleteMany({ where: { workspaceId: { in: VAULTS } } });
    await db.secret.deleteMany({ where: { id: { startsWith: P } } });
    await db.appConnection.deleteMany({ where: { id: { startsWith: P } } });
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
    for (const [id, vault] of [
      [A1, V1],
      [A2, V2],
      [OA, OV],
    ] as const) {
      await db.agent.create({
        data: {
          id,
          workspaceId: vault,
          name: `bot-${id}`,
          identifier: id,
        },
      });
    }
    await db.requestLog.createMany({
      data: [
        log(1, V1, A1, "allowed", day(0) + FIRST),
        log(2, V1, A1, "blocked", day(0) + FIRST),
        log(3, V2, A2, "allowed", day(1) + NOON),
        log(4, V1, A1, null, day(3) + NOON),
        // The first instant of the oldest of 4 days: counted.
        log(5, V2, A2, "approval", day(3) + FIRST),
        // The last instant of the day before: only in the 30 days.
        log(6, V1, A1, "rate_limited", day(4) + LAST),
        // The first instant of the oldest of 30 days: counted.
        log(7, V2, A2, "allowed", day(29) + FIRST),
        // The last instant of the day before: never counted.
        log(8, V1, A1, "allowed", day(30) + LAST),
        log(9, OV, OA, "allowed", day(0) + FIRST),
        // A row that names this organization's agent on the other
        // organization's vault: the vault decides, never the agent.
        log(10, OV, A1, "allowed", day(0) + FIRST),
        // A word the answer does not know is counted with the older rows.
        log(11, V1, A1, "something-else", day(1) + NOON),
      ],
    });
  });

  afterEach(() => {
    hooks.initUsageExtraCounts(null);
  });

  afterAll(async () => {
    if (db) await clean();
    await db?.$disconnect();
  });

  it("counts the last 4 days by day, vault, agent and result", async () => {
    const expected: Usage = {
      days: 4,
      total: 6,
      byDay: [d(3, 2, 0, 1, 0), d(2, 0), d(1, 2, 1), d(0, 2, 1, 0, 1)],
      byVault: [
        { vaultId: V1, count: 4 },
        { vaultId: V2, count: 2 },
      ],
      byAgent: [
        { agentId: A1, agentName: `bot-${A1}`, count: 4 },
        { agentId: A2, agentName: `bot-${A2}`, count: 2 },
      ],
      byResult: [
        { result: null, count: 2 },
        { result: "allowed", count: 2 },
        { result: "approval", count: 1 },
        { result: "blocked", count: 1 },
      ],
      byItem: [],
      extra: {},
    };
    expect(await usage("?days=4")).toEqual(expected);
    // Every member of a build with no team rules reads the same.
    expect(await usage("?days=4", MEMBER)).toEqual(expected);
  });

  it("counts 30 days when asked, and by default", async () => {
    const thirty = await usage("?days=30");
    expect(thirty.days).toBe(30);
    expect(thirty.total).toBe(8);
    expect(thirty.byDay).toHaveLength(30);
    expect(thirty.byDay[0]).toEqual(d(29, 1, 1));
    expect(thirty.byDay[29]).toEqual(d(0, 2, 1, 0, 1));
    expect(thirty.byDay.find((d) => d.date === day(4))?.count).toBe(1);
    expect(thirty.byDay.reduce((sum, d) => sum + d.count, 0)).toBe(8);
    expect(thirty.byVault).toEqual([
      { vaultId: V1, count: 5 },
      { vaultId: V2, count: 3 },
    ]);
    expect(thirty.byResult).toEqual([
      { result: "allowed", count: 3 },
      { result: null, count: 2 },
      { result: "approval", count: 1 },
      { result: "blocked", count: 1 },
      { result: "rate_limited", count: 1 },
    ]);
    expect(await usage()).toEqual(thirty);
  });

  it("counts 14 days when asked", async () => {
    const fourteen = await usage("?days=14");
    expect(fourteen.days).toBe(14);
    expect(fourteen.total).toBe(7);
    expect(fourteen.byDay).toHaveLength(14);
    expect(fourteen.byDay[0]?.date).toBe(day(13));
    expect(fourteen.byDay[13]).toEqual(d(0, 2, 1, 0, 1));
    expect(fourteen.byDay.reduce((sum, d) => sum + d.count, 0)).toBe(7);
  });

  it("another organization's requests are never counted", async () => {
    const other = await usage("?days=4", OTHER, OTHER_ORG);
    expect(other.total).toBe(2);
    expect(other.byVault).toEqual([{ vaultId: OV, count: 2 }]);
    // This organization's agent, on the other one's log: counted there,
    // and never named there.
    expect(other.byAgent).toEqual([
      { agentId: A1, agentName: null, count: 1 },
      { agentId: OA, agentName: `bot-${OA}`, count: 1 },
    ]);
    expect(JSON.stringify(other)).not.toContain(`bot-${A1}`);
    const text = await (await get("?days=30")).text();
    expect(text).not.toContain(OV);
    expect(text).not.toContain(OA);
  });

  it("an agent removed since keeps its count, with no name", async () => {
    await db.agent.delete({ where: { id: A2 } });
    expect((await usage("?days=4")).byAgent).toEqual([
      { agentId: A1, agentName: `bot-${A1}`, count: 4 },
      { agentId: A2, agentName: null, count: 2 },
    ]);
  });

  it("?vault= and ?agent= narrow inside the caller's vaults only", async () => {
    const vault = await usage(`?days=4&vault=${V2}`);
    expect(vault.total).toBe(2);
    expect(vault.byVault).toEqual([{ vaultId: V2, count: 2 }]);
    expect(vault.byAgent).toEqual([
      { agentId: A2, agentName: `bot-${A2}`, count: 2 },
    ]);
    expect(vault.byDay.map((d) => d.count)).toEqual([1, 0, 1, 0]);
    expect(await usage(`?days=4&agent=${A2}`)).toEqual(vault);
    // Another organization's agent: zeros, with every day still there.
    const foreign = await usage(`?days=4&agent=${OA}`);
    expect(foreign).toEqual({
      days: 4,
      total: 0,
      byDay: [3, 2, 1, 0].map((ago) => d(ago, 0)),
      byVault: [],
      byAgent: [],
      byResult: [],
      byItem: [],
      extra: {},
    });
    // This organization's agent named on the other one's vault: that row
    // is the other organization's.
    expect((await usage(`?days=4&agent=${A1}`)).total).toBe(4);
    expect((await usage(`?days=4&agent=${A1}`, OTHER, OTHER_ORG)).total).toBe(
      1,
    );
  });

  it("another organization's vault is 404 before any count is read", async () => {
    // The client is a proxy, so its SQL call is swapped by hand and put
    // back by hand.
    const original = db.$queryRaw;
    let rawCalls = 0;
    const bound: unknown[][] = [];
    const counting = (...args: Parameters<typeof db.$queryRaw>) => {
      rawCalls += 1;
      const [query] = args;
      if ("strings" in query) bound.push([...query.values]);
      return original.apply(db, args);
    };
    Reflect.set(db, "$queryRaw", counting);
    try {
      const asked: unknown[] = [];
      hooks.initUsageExtraCounts(async (scope) => {
        asked.push(scope);
        return {};
      });
      for (const user of [OWNER, MEMBER]) {
        const res = await get(`?vault=${OV}`, user);
        expect(res.status).toBe(404);
        expect(await res.text()).not.toContain(OV);
      }
      expect(rawCalls).toBe(0);
      expect(asked).toEqual([]);
      // Positive control: the same counters see a read that is let through.
      await usage(`?vault=${V1}`);
      // Two SQL reads: the count by day and today's items.
      expect(rawCalls).toBe(2);
      expect(asked).toHaveLength(1);
      // The count by day is bound to the vault and to the start of the
      // span. Today's items to the vault (each join fenced too), to the
      // start of today. Nothing else.
      expect(bound).toEqual([
        [V1, `${day(29)}T00:00:00.000`],
        [V1, `${day(0)}T00:00:00.000`, V1, V1],
      ]);
    } finally {
      Reflect.set(db, "$queryRaw", original);
    }
  });

  it("adds the build's counts, asked for the caller's vaults only", async () => {
    // With no hook the answer adds nothing.
    expect((await usage("?days=4")).extra).toEqual({});

    const asked: {
      organizationId: string;
      vaultIds: string[];
      agentId?: string;
      since: string;
    }[] = [];
    hooks.initUsageExtraCounts(async (scope) => {
      asked.push({
        organizationId: scope.organizationId,
        vaultIds: [...scope.vaultIds].sort(),
        agentId: scope.agentId,
        since: scope.since.toISOString(),
      });
      return { widgets: 7 };
    });
    expect((await usage("?days=4")).extra).toEqual({ widgets: 7 });
    expect((await usage(`?days=30&vault=${V2}&agent=${A2}`)).extra).toEqual({
      widgets: 7,
    });
    expect((await usage("?days=4", OTHER, OTHER_ORG)).extra).toEqual({
      widgets: 7,
    });
    expect(asked).toEqual([
      {
        organizationId: ORG,
        vaultIds: [V1, V2],
        agentId: undefined,
        since: day(3) + FIRST,
      },
      {
        organizationId: ORG,
        vaultIds: [V2],
        agentId: A2,
        since: day(29) + FIRST,
      },
      {
        organizationId: OTHER_ORG,
        vaultIds: [OV],
        agentId: undefined,
        since: day(3) + FIRST,
      },
    ]);
  });

  it("refuses a span it does not know, and a caller it does not know", async () => {
    for (const query of ["?days=7", "?days=0", "?days=abc", "?days=4.5"]) {
      const res = await get(query);
      expect({ query, status: res.status }).toEqual({ query, status: 422 });
    }
    expect((await app.request("/v2/usage")).status).toBe(401);
    const stranger = await get("", OWNER, OTHER_ORG);
    expect(stranger.status).toBe(401);
    await db.organizationMember.updateMany({
      where: { organizationId: ORG, userId: MEMBER },
      data: { status: "suspended" },
    });
    const suspended = await get("", MEMBER);
    expect(suspended.status).not.toBe(200);
    expect(await suspended.text()).not.toContain(V1);
  });

  it("a caller pinned to one vault counts that vault only", async () => {
    const { readUsage } =
      await import("../../services/vault-activity-service.js");
    const pinned = {
      userId: OWNER,
      organizationId: ORG,
      scope: "workspace",
      workspaceId: V2,
    } as const;
    const counted = await readUsage(pinned, 4, {});
    expect(counted.total).toBe(2);
    expect(counted.byVault).toEqual([{ vaultId: V2, count: 2 }]);
    await expect(readUsage(pinned, 4, { vaultId: V1 })).rejects.toThrow(
      "You cannot use this vault.",
    );
  });

  it("a day is a UTC day, whatever the hour it is read at", async () => {
    const { usageDates } =
      await import("../../services/vault-activity-service.js");
    expect(usageDates(4, new Date("2026-03-01T00:00:00.000Z"))).toEqual([
      "2026-02-26",
      "2026-02-27",
      "2026-02-28",
      "2026-03-01",
    ]);
    expect(usageDates(4, new Date("2026-03-01T23:59:59.999Z"))[3]).toBe(
      "2026-03-01",
    );
    expect(usageDates(30, new Date("2026-03-01T12:00:00.000Z"))[0]).toBe(
      "2026-01-31",
    );
  });

  describe("byItem: today's most used items", () => {
    const S = (n: number) => `${P}s${n}`;
    const APP = `${P}app`;
    const OS = `${P}os`;
    const secret = (id: string, vault: string, name: string) => ({
      id,
      workspaceId: vault,
      name,
      type: "generic",
      hostPattern: "api.example.com",
    });
    const used = (
      n: number,
      vault: string,
      items: string[],
      at: string,
      agent = vault === V1 ? A1 : A2,
    ) => ({ ...log(n, vault, agent, "allowed", at), itemIds: items });

    beforeEach(async () => {
      await db.secret.createMany({
        data: [
          secret(S(1), V1, "GitHub token"),
          secret(S(2), V1, "Linear key"),
          secret(S(3), V2, "Sentry token"),
          secret(S(4), V2, "Stripe test key"),
          secret(S(5), V1, "OpenAI key"),
          secret(S(6), V1, "Sixth"),
          secret(OS, OV, "Other org key"),
        ],
      });
      await db.appConnection.create({
        data: { id: APP, workspaceId: V2, provider: "github" },
      });
      await db.requestLog.deleteMany({
        where: { workspaceId: { in: VAULTS } },
      });
      await db.requestLog.createMany({
        data: [
          used(20, V1, [S(1)], day(0) + FIRST),
          used(21, V1, [S(1), S(2)], day(0) + NOON),
          used(22, V1, [S(1)], day(0) + NOON),
          used(23, V1, [S(2)], day(0) + NOON),
          used(24, V2, [S(3), APP], day(0) + NOON),
          used(25, V2, [S(4)], day(0) + NOON),
          used(26, V1, [S(5)], day(0) + NOON),
          used(27, V1, [S(6)], day(0) + NOON),
          // The last instant of yesterday: not today.
          used(28, V1, [S(6), S(6), S(6)], day(1) + LAST),
          used(29, V1, [S(6)], day(1) + LAST),
          // Another organization's vault, naming this one's item: never.
          used(30, OV, [S(1), OS], day(0) + NOON, OA),
        ],
      });
    });

    it("names the top 5 of today, most first, with their names", async () => {
      const { byItem } = await usage("?days=4");
      expect(byItem).toEqual([
        { itemId: S(1), name: "GitHub token", count: 3 },
        { itemId: S(2), name: "Linear key", count: 2 },
        // An app with no label is named after its provider.
        { itemId: APP, name: "GitHub", count: 1 },
        { itemId: S(5), name: "OpenAI key", count: 1 },
        { itemId: S(3), name: "Sentry token", count: 1 },
      ]);
      // Today only, and the same with ?days=30.
      expect((await usage("?days=30")).byItem).toEqual(byItem);
      // The other organization sees its own item only.
      expect((await usage("?days=4", OTHER, OTHER_ORG)).byItem).toEqual([
        { itemId: OS, name: "Other org key", count: 1 },
      ]);
    });

    it("narrows with ?vault= and ?agent=", async () => {
      const v2 = [
        { itemId: APP, name: "GitHub", count: 1 },
        { itemId: S(3), name: "Sentry token", count: 1 },
        { itemId: S(4), name: "Stripe test key", count: 1 },
      ];
      expect((await usage(`?days=4&vault=${V2}`)).byItem).toEqual(v2);
      expect((await usage(`?days=4&agent=${A2}`)).byItem).toEqual(v2);
    });

    it("a deleted item drops out", async () => {
      // Control: it is there first.
      expect((await usage("?days=4")).byItem[0]?.itemId).toBe(S(1));
      await db.secret.update({
        where: { id: S(1) },
        data: { deletedAt: new Date() },
      });
      const ids = (await usage("?days=4")).byItem.map((i) => i.itemId);
      expect(ids).not.toContain(S(1));
      expect(ids[0]).toBe(S(2));
    });

    it("a moved item counts only where the caller can use it now", async () => {
      // Control: there before the move, asking for the vault it is in.
      expect(
        (await usage(`?days=4&vault=${V1}`)).byItem.map((i) => i.itemId),
      ).toContain(S(1));
      // Moved to another vault: asking for the vault it left, it is gone.
      await db.secret.update({
        where: { id: S(1) },
        data: { workspaceId: V2 },
      });
      expect(
        (await usage(`?days=4&vault=${V1}`)).byItem.map((i) => i.itemId),
      ).not.toContain(S(1));
      // Moved out of every vault the caller can use: gone, though its
      // requests were on this organization's vault.
      await db.secret.update({
        where: { id: S(1) },
        data: { workspaceId: OV },
      });
      expect(
        (await usage("?days=4")).byItem.map((i) => i.itemId),
      ).not.toContain(S(1));
      // The other organization counts only rows on its own vaults: the
      // one request there that named it.
      expect((await usage("?days=4", OTHER, OTHER_ORG)).byItem).toEqual([
        { itemId: S(1), name: "GitHub token", count: 1 },
        { itemId: OS, name: "Other org key", count: 1 },
      ]);
    });

    it("the old fields keep their shape next to the new ones", async () => {
      const answer = await usage("?days=4");
      expect(Object.keys(answer).sort()).toEqual([
        "byAgent",
        "byDay",
        "byItem",
        "byResult",
        "byVault",
        "days",
        "extra",
        "total",
      ]);
      for (const entry of answer.byDay) {
        expect(Object.keys(entry).sort()).toEqual([
          "byResult",
          "count",
          "date",
        ]);
        // The split never adds up to more than the day.
        const { allowed, approval, blocked } = entry.byResult;
        expect(allowed + approval + blocked).toBeLessThanOrEqual(entry.count);
      }
      expect(answer.total).toBe(
        answer.byDay.reduce((sum, entry) => sum + entry.count, 0),
      );
    });
  });
});
