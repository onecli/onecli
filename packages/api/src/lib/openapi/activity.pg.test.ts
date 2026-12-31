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
type Json = import("@onecli/db").Prisma.InputJsonValue;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

interface Row {
  id: string;
  createdAt: string;
  vaultId: string;
  sessionId: string;
  sessionName: string | null;
  sessionStartedBy: {
    person: string | null;
    identity: { name: string; kind: string; deleted: boolean } | null;
    mcpApp: { name: string } | null;
  } | null;
  method: string;
  host: string;
  path: string;
  provider: string;
  status: number;
  latencyMs: number;
  result: string | null;
  approval: string | null;
  answeredBy: { person: string | null; left: boolean } | null;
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
  // Never answered as written: a rule's name and a user id live here.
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
      // Its starter has no account: nobody is named.
      sessionStartedBy: { person: null, identity: null, mcpApp: null },
      method: "POST",
      host: "api.example.com",
      path: "/things/7",
      provider: "example",
      status: 200,
      latencyMs: 17,
      result: "rate_limited",
      // Not held for a person, so no answer of one.
      approval: null,
      answeredBy: null,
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

  it("a row says who started its session: a person, a machine, a deleted one, a device, a chat app", async () => {
    const [CI, OLD, MAC] = [`${P}ci`, `${P}old-ci`, `${P}mac`];
    const FOREIGN = `${P}foreign`;
    await db.identity.createMany({
      data: [
        { id: CI, organizationId: ORG, vaultId: V1, name: "ci" },
        {
          id: OLD,
          organizationId: ORG,
          vaultId: V1,
          name: "old-ci",
          deletedAt: new Date(),
        },
        { id: MAC, organizationId: ORG, userId: MEMBER, name: "mac" },
        { id: FOREIGN, organizationId: OTHER_ORG, vaultId: OV, name: PLANTED },
      ],
    });
    const starters = [
      { startedVia: "dashboard", startedByUserId: OWNER },
      { startedVia: "identity", startedByIdentityId: CI },
      { startedVia: "identity", startedByIdentityId: OLD },
      { startedVia: "identity", startedByIdentityId: MAC },
      {
        startedVia: "mcp",
        startedByUserId: OWNER,
        startedByMcpClient: "https://claude.ai/oauth/mcp-oauth-client-metadata",
      },
      // A row that names another organization's machine: it is not read.
      { startedVia: "identity", startedByIdentityId: FOREIGN },
    ];
    for (const [n, starter] of starters.entries()) {
      const id = `${P}by-${n}`;
      await db.agentSession.create({
        data: {
          id,
          organizationId: ORG,
          vaultId: V1,
          name: id,
          tokenId: `${id}-token`,
          secretHash: `${id}-hash`,
          ...starter,
        },
      });
      await db.requestLog.create({ data: log(20 + n, V1, id, "allowed") });
    }
    // A session deleted since: no name, and nobody named.
    await db.requestLog.create({
      data: log(26, V1, `${P}deleted`, "allowed"),
    });
    const { data } = await page();
    const starterOf = (n: number) =>
      data.find((row) => row.id === L(n))?.sessionStartedBy;
    const machine = { kind: "machine", paused: false, deleted: false };
    expect([20, 21, 22, 23, 24, 25, 26].map(starterOf)).toEqual([
      { person: `${OWNER}@example.com`, identity: null, mcpApp: null },
      {
        person: null,
        identity: { ...machine, id: CI, name: "ci" },
        mcpApp: null,
      },
      {
        person: null,
        identity: { ...machine, id: OLD, name: "old-ci", deleted: true },
        mcpApp: null,
      },
      {
        person: `${MEMBER}@example.com`,
        identity: { ...machine, id: MAC, name: "mac", kind: "device" },
        mcpApp: null,
      },
      {
        person: `${OWNER}@example.com`,
        identity: null,
        mcpApp: { id: "claude", name: "Claude" },
      },
      { person: null, identity: null, mcpApp: null },
      null,
    ]);
    // This organization's session, named on the other one's vault: who
    // started it is not read across the fence.
    const other = await page("", OTHER, OTHER_ORG);
    expect(
      other.data.find((row) => row.id === L(8))?.sessionStartedBy,
    ).toBeNull();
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

  it("?q= finds a request by its host, its path or its session's name, any case", async () => {
    // The path of one row.
    expect(await ids("?q=/things/5")).toEqual([L(5)]);
    // The host every row has, in another case: this organization's rows.
    expect(await ids("?q=API.Example")).toEqual([
      L(7),
      L(5),
      L(4),
      L(3),
      L(2),
      L(1),
    ]);
    // A session's name: its requests, on the caller's vaults only.
    expect(await ids(`?q=BOT-${A2}`)).toEqual([L(5), L(3)]);
    // Narrowed by the other filters, as they narrow each other.
    expect(await ids(`?q=bot-${A1}&result=blocked`)).toEqual([L(2)]);
    expect(await ids(`?q=things&vault=${V2}`)).toEqual([L(5), L(3)]);
    // Read as text: a pattern's signs match themselves, so nothing here.
    expect(await ids("?q=%25")).toEqual([]);
    expect(await ids("?q=thing_")).toEqual([]);
    // Another organization's session by name: nothing of theirs.
    expect(await ids(`?q=bot-${OA}`)).toEqual([]);
    expect(await ids("?q=nothing-like-this")).toEqual([]);
  });

  it("refuses a filter it does not know", async () => {
    for (const query of [
      "?q=",
      `?q=${"x".repeat(101)}`,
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

  it("a held request says how it ended, from the gateway's two words and nothing else", async () => {
    const held = (
      n: number,
      extraData: Json | undefined,
      decision = "approval",
    ) => ({ ...log(n, V1, A1, decision), extraData });
    await db.requestLog.createMany({
      data: [
        held(20, { decision: "approval_approved" }),
        held(21, { decision: "approval_denied", approval_reason: "denied" }),
        held(22, { decision: "approval_denied", approval_reason: "timed out" }),
        // Written while the request still waited.
        held(23, { decision: "approval_pending" }),
        // A word of a newer gateway: not passed on, not guessed.
        held(24, { decision: "approval_escalated" }),
        held(25, { decision: "approval_denied", approval_reason: "revoked" }),
        held(26, { decision: "approval_denied" }),
        // Not an object.
        held(27, "approval_approved"),
        held(28, ["approval_approved"]),
        // A reason, and a decision, that are not strings.
        held(29, { decision: "approval_denied", approval_reason: 1 }),
        held(30, {
          decision: "approval_denied",
          approval_reason: ["denied"],
        }),
        held(31, { decision: { is: "approval_approved" } }),
        // An older row with no extra data at all.
        held(32, undefined),
        // Not held: what its extra data (wrongly) says is not read.
        held(
          33,
          { decision: "approval_denied", approval_reason: "denied" },
          "allowed",
        ),
        held(34, { decision: "approval_approved" }, "blocked"),
        // A word that is a property of every object is not a word of the table.
        held(35, { decision: "constructor" }),
        held(36, { decision: "approval_denied", approval_reason: "toString" }),
        // The agent cancelled it, replaced it, or closed its connection.
        held(37, { decision: "approval_cancelled" }),
        // Not held: its cancelled word is not read either.
        held(38, { decision: "approval_cancelled" }, "allowed"),
      ],
    });
    const rows = (await page(`?vault=${V1}`)).data;
    const approvalOf = (n: number) => {
      const row = rows.find(({ id }) => id === L(n));
      expect({ n, found: row !== undefined }).toEqual({ n, found: true });
      return row?.approval;
    };
    expect([20, 21, 22, 37].map(approvalOf)).toEqual([
      "approved",
      "denied",
      "expired",
      "cancelled",
    ]);
    for (const n of [
      23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 38,
    ])
      expect({ n, approval: approvalOf(n) }).toEqual({ n, approval: null });
    // The rows of the suite, with no decision in their extra data.
    for (const n of [1, 2, 4, 7])
      expect({ n, approval: approvalOf(n) }).toEqual({ n, approval: null });
    expect((await page("")).data.find(({ id }) => id === L(5))?.approval).toBe(
      null,
    );
    // What it is filed under does not change: every held row, however it
    // ended, is still a held row.
    expect(await ids(`?vault=${V1}&result=approval`)).toEqual(
      [37, 36, 35, 32, 31, 30, 29, 28, 27, 26, 25, 24, 23, 22, 21, 20].map(L),
    );
    expect(await ids(`?vault=${V1}&result=allowed`)).toEqual([
      L(38),
      L(33),
      L(1),
    ]);
  });

  it("a held request's answer never holds what the gateway wrote: the user id, the rule, the approval's id", async () => {
    const WHO = "who-answered-3b9c-do-not-leak";
    const RULE = "rule-name-5d2a-do-not-leak";
    const RULE_ID = "rule-id-8e4f-do-not-leak";
    const APPROVAL = "approval-id-1c7b-do-not-leak";
    await db.requestLog.createMany({
      data: (
        [
          { decision: "approval_approved" },
          { decision: "approval_denied", approval_reason: "denied" },
          { decision: "approval_denied", approval_reason: "timed out" },
          { decision: "approval_pending" },
          { decision: "approval_cancelled" },
        ] satisfies Record<string, string>[]
      ).map((ended, i) => ({
        ...log(40 + i, V1, A1, "approval"),
        extraData: {
          ...ended,
          approval_id: APPROVAL,
          approved_by: WHO,
          matched_rule_name: RULE,
          matched_rule_id: RULE_ID,
        },
      })),
    });
    const res = await get(`?vault=${V1}&result=approval`);
    expect(res.status).toBe(200);
    const text = await res.text();
    for (const planted of [WHO, RULE, RULE_ID, APPROVAL, PLANTED])
      expect(text).not.toContain(planted);
    for (const key of [
      "approved_by",
      "approval_id",
      "approval_reason",
      "matched_rule",
      "extra",
      "timed out",
      "approval_denied",
      "approval_approved",
      "approval_pending",
      "approval_cancelled",
    ])
      expect(text).not.toContain(key);
    const body = JSON.parse(text) as Page;
    expect(body.data.map((row) => [row.id, row.approval])).toEqual([
      [L(44), "cancelled"],
      [L(43), null],
      [L(42), "expired"],
      [L(41), "denied"],
      [L(40), "approved"],
    ]);
    // These fields and no other.
    expect(Object.keys(body.data[0] ?? {}).sort()).toEqual(
      [
        "answeredBy",
        "approval",
        "createdAt",
        "host",
        "id",
        "latencyMs",
        "method",
        "path",
        "provider",
        "result",
        "serviceIds",
        "services",
        "sessionId",
        "sessionName",
        "sessionStartedBy",
        "status",
        "vaultId",
      ].sort(),
    );
  });

  it("names who approved or denied a held request, and says when they left", async () => {
    await db.user.update({
      where: { id: OWNER },
      data: { name: "Dana Levi" },
    });
    const answered = (
      n: number,
      by: Json | undefined,
      ended: Record<string, string> = { decision: "approval_approved" },
      decision = "approval",
    ) => ({
      ...log(n, V1, A1, decision),
      extraData: { ...ended, ...(by === undefined ? {} : { approved_by: by }) },
    });
    const denied = (approval_reason: string) => ({
      decision: "approval_denied",
      approval_reason,
    });
    await db.requestLog.createMany({
      data: [
        answered(50, OWNER),
        answered(51, OWNER, denied("denied")),
        // No name of their own: their email, as a session's starter has.
        answered(52, MEMBER),
        // A member of another organization only: never named here.
        answered(53, OTHER),
        // An account that is gone.
        answered(54, `${P}deleted`),
        // Not known who: an older gateway, or not a word.
        answered(55, undefined),
        answered(56, 7),
        answered(57, ""),
        // No person's answer ended these, whatever the row holds.
        answered(58, OWNER, denied("timed out")),
        answered(59, OWNER, denied("no_longer_allowed")),
        answered(60, OWNER, { decision: "approval_cancelled" }),
        answered(61, OWNER, { decision: "approval_pending" }),
        answered(62, OWNER, { decision: "approval_approved" }, "allowed"),
      ],
    });
    const read = async (user = OWNER) => {
      const res = await get(`?vault=${V1}`, user);
      expect(res.status).toBe(200);
      const text = await res.text();
      const { data } = JSON.parse(text) as Page;
      return {
        text,
        by: (n: number) => {
          const row = data.find(({ id }) => id === L(n));
          expect({ n, found: row !== undefined }).toEqual({ n, found: true });
          return row?.answeredBy;
        },
      };
    };
    const dana = { person: "Dana Levi", left: false };
    const gone = { person: null, left: true };
    // The same for a plain member of the vault as for an owner.
    for (const reader of [OWNER, MEMBER]) {
      const { text, by } = await read(reader);
      expect([50, 51, 52, 53, 54].map(by)).toEqual([
        dana,
        dana,
        { person: `${MEMBER}@example.com`, left: false },
        gone,
        gone,
      ]);
      for (const n of [55, 56, 57, 58, 59, 60, 61, 62])
        expect({ n, by: by(n) }).toEqual({ n, by: null });
      // A name only: no id, and no email of a person who has a name.
      expect(text).not.toContain(`"${OWNER}"`);
      expect(text).not.toContain(`${OWNER}@example.com`);
      expect(text).not.toContain(OTHER + "@");
      expect(text).not.toContain(`${P}deleted`);
    }
    // Suspended: named, and said to have left.
    const membership = { organizationId: ORG, userId: MEMBER };
    await db.organizationMember.updateMany({
      where: membership,
      data: { status: "suspended" },
    });
    expect((await read()).by(52)).toEqual({
      person: `${MEMBER}@example.com`,
      left: true,
    });
    // Removed: the organization has no tie to them, so they are not named.
    await db.organizationMember.deleteMany({ where: membership });
    const removed = await read();
    expect(removed.by(52)).toEqual(gone);
    expect(removed.text).not.toContain(`${MEMBER}@example.com`);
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
