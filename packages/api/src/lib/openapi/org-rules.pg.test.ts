// No edition pin: it runs in both CI lanes. A stand-in access check (every
// member has full standing in their organization) keeps one law in both.
// Who may read or change these rules in a build with teams is in the
// private suite.
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * `/v2/org/rules` in the public build, on REAL PostgreSQL. What must hold
 * in every build: a caller reads and changes the rules of their own
 * organization and of no other, a change is enforced when the call
 * returns, a refused change leaves nothing behind, and every change is
 * audited and tells the gateway.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "v2orl-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const OWNER = `${P}owner`;
const OTHER = `${P}other`;
const USERS = [OWNER, OTHER];
const V1 = `${P}v1`;
const OV = `${P}ov`;
const VAULTS = [V1, OV];
/** Built at run time so the file holds no key-shaped literal. */
const made = (tag: string) => [P, tag, "0123456789abcdef"].join("-");
// The gateway's door for the api: an address and a secret of 32 characters
// or more. The flush is recorded, not sent.
const GATEWAY = "http://gateway.v2orl.test";
const DOOR_SECRET = made("gateway-door-value");

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

interface OrgRule {
  id: string;
  priority: number;
  enabled: boolean;
  source: string;
  name: string;
  description: string | null;
  action: string;
  rateLimit: number | null;
  rateLimitWindow: string | null;
  requireApproval: boolean;
  conditions: unknown;
  identities: { type: string; id: string }[];
  targets: Record<string, unknown>[];
  createdAt: string;
}

const session = (user: string, org: string) => ({
  authorization: `Bearer s-${user}`,
  "x-organization-id": org,
});
const OURS = session(OWNER, ORG);
const THEIRS = session(OTHER, OTHER_ORG);

const call = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  headers: Record<string, string> = OURS,
) =>
  app.request(`/v2/org/rules${path}`, {
    method,
    headers:
      body === undefined
        ? headers
        : { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const host = (name: string) => ({
  kind: "network",
  hostPattern: `${name}.example.test`,
});

const create = async (
  name: string,
  more: Record<string, unknown> = {},
  headers: Record<string, string> = OURS,
): Promise<OrgRule> => {
  const res = await call(
    "POST",
    "",
    { name, action: "block", targets: [host(name)], ...more },
    headers,
  );
  const text = await res.text();
  expect({ name, status: res.status, text }).toMatchObject({ status: 201 });
  return JSON.parse(text) as OrgRule;
};

const list = async (
  headers: Record<string, string> = OURS,
): Promise<OrgRule[]> => {
  const res = await call("GET", "", undefined, headers);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: OrgRule[]; nextCursor: null };
  expect(body.nextCursor).toBeNull();
  return body.data;
};

/** What is enforced for an organization: the newest published set, by name. */
const enforced = async (organizationId: string) =>
  (
    await db.$queryRaw<{ name: string; action: string }[]>`
      SELECT r.name, r.action FROM policy_rules r
      WHERE r.organization_id = ${organizationId}
        AND r.scope = 'organization' AND r.status = 'published'
        AND r.enabled = true AND r.is_default = false
        AND r.generation = (
          SELECT max(generation) FROM policy_rules
          WHERE organization_id = ${organizationId}
            AND scope = 'organization' AND status = 'published')
      ORDER BY r.priority, r.id`
  ).map((row) => `${row.name}:${row.action}`);

const stored = (organizationId: string) =>
  db.policyRuleV2.count({ where: { organizationId } });

/** The gateway calls a change made, by what each asked to flush. */
let flushed: unknown[] = [];

const auditRows = (organizationId: string) =>
  db.auditLog.findMany({
    where: { organizationId, resource: "policy" },
    select: { action: true, userId: true, source: true, metadata: true },
    orderBy: { createdAt: "asc" },
  });

describe.skipIf(!PROOF_URL)("/v2/org/rules (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    // Test values, in parts so the file holds no key-shaped literal.
    process.env.OAUTH_STATE_SECRET = [
      "pg-proof-cursor-secret",
      "0123456789",
    ].join("-");
    process.env.CREDENTIAL_PEPPER_SECRET ??= [
      "pg-proof-credential-pepper",
      "0123456789ab",
    ].join("-");
    process.env.GATEWAY_INTERNAL_URL = GATEWAY;
    process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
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
          // Stand-ins: which actions a plan allows is not this suite's.
          ruleActionGate: { assertAllowed: async () => {} },
          policyCheck: { validate: async () => {} },
        },
      },
    );
  }, 120_000);

  const clean = async () => {
    const organizationId = { in: [ORG, OTHER_ORG] };
    await db.policyRuleV2.deleteMany({ where: { organizationId } });
    await db.auditLog.deleteMany({
      where: { OR: [{ organizationId }, { userId: { in: USERS } }] },
    });
    await db.managingKey.deleteMany({ where: { userId: { in: USERS } } });
    await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
    await db.organizationMember.deleteMany({ where: { organizationId } });
    await db.user.deleteMany({ where: { id: { in: USERS } } });
    await db.organization.deleteMany({ where: { id: organizationId } });
  };

  beforeEach(async () => {
    await clean();
    flushed = [];
    const { vaultAccessProfileCreate } =
      await import("../../services/access-profile-service.js");
    for (const org of [ORG, OTHER_ORG]) {
      await db.organization.create({
        data: { id: org, name: org, slug: `${org}-slug` },
      });
    }
    for (const [user, org, vault] of [
      [OWNER, ORG, V1],
      [OTHER, OTHER_ORG, OV],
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
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === `${GATEWAY}/internal/cache/invalidate`) {
        flushed.push(JSON.parse(String(init?.body)));
      }
      return new Response("{}");
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (db) await clean();
    await db?.$disconnect();
  });

  it("makes a rule, answers it whole, and enforces it on return", async () => {
    expect(await list()).toEqual([]);
    const rule = await create("first", { description: "the first rule" });
    expect(rule).toEqual({
      id: rule.id,
      priority: rule.priority,
      enabled: true,
      source: "custom",
      name: "first",
      description: "the first rule",
      action: "block",
      rateLimit: null,
      rateLimitWindow: null,
      requireApproval: false,
      conditions: null,
      identities: [],
      targets: [
        {
          kind: "network",
          hostPattern: "first.example.test",
          pathPattern: null,
          method: null,
        },
      ],
      createdAt: rule.createdAt,
    });
    expect(new Date(rule.createdAt).toISOString()).toBe(rule.createdAt);
    expect(await enforced(ORG)).toEqual(["first:block"]);
    // The read of one and the list answer the same row.
    const one = await call("GET", `/${rule.id}`);
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual(rule);
    expect(await list()).toEqual([rule]);
    // A second rule is read after the first.
    const second = await create("second", { action: "allow" });
    expect((await list()).map((r) => r.name)).toEqual(["first", "second"]);
    expect(second.priority).toBeGreaterThan(rule.priority);
    expect(await enforced(ORG)).toEqual(["first:block", "second:allow"]);
  });

  it("a condition's text goes in and comes out as text", async () => {
    const rule = await create("cond", {
      conditions: [{ target: "body", operator: "contains", text: "needle" }],
    });
    expect(rule.conditions).toEqual([
      { target: "body", operator: "contains", text: "needle" },
    ]);
    // Stored as every other rule write stores it.
    const row = await db.policyRuleV2.findUnique({
      where: { id: rule.id },
      select: { conditions: true },
    });
    expect(row?.conditions).toEqual([
      { target: "body", operator: "contains", value: "needle" },
    ]);
    // A change to the text, then none at all.
    const changed = await call("PATCH", `/${rule.id}`, {
      conditions: [
        { target: "body", operator: "contains", text: "other", key: "k" },
      ],
    });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as OrgRule).conditions).toEqual([
      { target: "body", operator: "contains", text: "other", key: "k" },
    ]);
    const cleared = await call("PATCH", `/${rule.id}`, { conditions: null });
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as OrgRule).conditions).toBeNull();
    // The name the other rule writes use is not a field here.
    const old = await call("POST", "", {
      name: "old-name",
      action: "block",
      targets: [host("old-name")],
      conditions: [{ target: "body", operator: "contains", value: "needle" }],
    });
    expect(old.status).toBe(422);
    expect((await list()).map((r) => r.name)).toEqual(["cond"]);
  });

  it("a rule made with text is read back with text, and no other name", async () => {
    const rule = await create("read-back", {
      conditions: [{ target: "body", operator: "contains", text: "needle" }],
    });
    for (const path of ["", `/${rule.id}`]) {
      const res = await call("GET", path);
      expect(res.status).toBe(200);
      const body = (await res.json()) as OrgRule | { data: OrgRule[] };
      const read = "data" in body ? body.data[0] : body;
      expect(read?.conditions).toEqual([
        { target: "body", operator: "contains", text: "needle" },
      ]);
      const [condition] = read?.conditions as Record<string, unknown>[];
      expect(Object.keys(condition ?? {}).sort()).toEqual([
        "operator",
        "target",
        "text",
      ]);
    }
  });

  it("changes the fields sent, leaves the rest, and removes a rule", async () => {
    const rule = await create("edit", { action: "allow" });
    const res = await call("PATCH", `/${rule.id}`, {
      name: "edited",
      rateLimit: 5,
      rateLimitWindow: "minute",
      identities: [{ type: "user", id: OWNER }],
    });
    const text = await res.text();
    expect({ status: res.status, text }).toMatchObject({ status: 200 });
    expect(JSON.parse(text)).toEqual({
      ...rule,
      name: "edited",
      rateLimit: 5,
      rateLimitWindow: "minute",
      identities: [{ type: "user", id: OWNER }],
    });
    expect(await enforced(ORG)).toEqual(["edited:allow"]);
    // Off: kept, and no longer enforced.
    const off = await call("PATCH", `/${rule.id}`, { enabled: false });
    expect(off.status).toBe(200);
    expect(await enforced(ORG)).toEqual([]);
    expect((await list()).map((r) => r.enabled)).toEqual([false]);
    // Removed: gone from the list, and a second removal finds nothing.
    await create("stays");
    expect((await call("DELETE", `/${rule.id}`)).status).toBe(204);
    expect((await list()).map((r) => r.name)).toEqual(["stays"]);
    expect(await enforced(ORG)).toEqual(["stays:block"]);
    expect((await call("DELETE", `/${rule.id}`)).status).toBe(404);
    expect((await call("GET", `/${rule.id}`)).status).toBe(404);
  });

  it("names a vault's level vault both ways, and stores the old word", async () => {
    const rule = await create("levels", {
      action: "allow",
      targets: [
        { kind: "app", provider: "github", connectionScope: "vault" },
        { kind: "secret", secretScope: "vault" },
      ],
    });
    expect(rule.targets).toEqual([
      {
        kind: "app",
        provider: "github",
        tools: [],
        connectionScope: "vault",
      },
      { kind: "secret", secretId: null, secretScope: "vault" },
    ]);
    // What the gateway reads is the stored word, unchanged.
    const levels = async () =>
      db.$queryRaw<
        { kind: string; app: string | null; secret: string | null }[]
      >`
        SELECT t.kind, t.app_connection_scope AS app, t.secret_scope AS secret
        FROM policy_rule_targets t JOIN policy_rules r ON r.id = t.rule_id
        WHERE r.organization_id = ${ORG} AND r.status = 'draft'
        ORDER BY t.kind`;
    expect(await levels()).toEqual([
      { kind: "app", app: "workspace", secret: null },
      { kind: "secret", app: null, secret: "workspace" },
    ]);
    const one = await call("GET", `/${rule.id}`);
    expect(await one.json()).toEqual(rule);
    // The organization's level keeps its name.
    const res = await call("PATCH", `/${rule.id}`, {
      targets: [
        { kind: "app", provider: "github", connectionScope: "organization" },
        { kind: "secret", secretScope: "vault" },
      ],
    });
    const text = await res.text();
    expect({ status: res.status, text }).toMatchObject({ status: 200 });
    expect((JSON.parse(text) as OrgRule).targets).toEqual([
      {
        kind: "app",
        provider: "github",
        tools: [],
        connectionScope: "organization",
      },
      { kind: "secret", secretId: null, secretScope: "vault" },
    ]);
    expect(await levels()).toEqual([
      { kind: "app", app: "organization", secret: null },
      { kind: "secret", app: null, secret: "workspace" },
    ]);
  });

  it("each organization reads and changes its own rules only", async () => {
    const ours = await create("ours");
    const theirs = await create("theirs", {}, THEIRS);
    expect((await list()).map((r) => r.name)).toEqual(["ours"]);
    expect((await list(THEIRS)).map((r) => r.name)).toEqual(["theirs"]);
    // The other organization's rule, named by id, is not found.
    for (const [method, body] of [
      ["GET", undefined],
      ["PATCH", { name: "taken" }],
      ["DELETE", undefined],
    ] as const) {
      const res = await call(method, `/${theirs.id}`, body);
      expect({ method, status: res.status }).toEqual({ method, status: 404 });
      expect(await res.text()).not.toContain("theirs");
    }
    // A member of one organization cannot name the other.
    for (const [user, org] of [
      [OWNER, OTHER_ORG],
      [OTHER, ORG],
    ] as const) {
      for (const [method, path, body] of [
        ["GET", "", undefined],
        ["POST", "", { name: "x", action: "block", targets: [host("x")] }],
        ["GET", `/${ours.id}`, undefined],
        ["PATCH", `/${ours.id}`, { name: "taken" }],
        ["DELETE", `/${ours.id}`, undefined],
      ] as const) {
        const res = await call(method, path, body, session(user, org));
        expect({ user, method, path, status: res.status }).toEqual({
          user,
          method,
          path,
          status: 401,
        });
      }
    }
    expect((await list()).map((r) => r.name)).toEqual(["ours"]);
    expect((await list(THEIRS)).map((r) => r.name)).toEqual(["theirs"]);
    expect(await enforced(OTHER_ORG)).toEqual(["theirs:block"]);
    // A rule cannot be for a person of the other organization.
    const foreign = await call("POST", "", {
      name: "for-their-person",
      action: "block",
      targets: [host("for-their-person")],
      identities: [{ type: "user", id: OTHER }],
    });
    expect(foreign.status).toBe(422);
    const moved = await call("PATCH", `/${ours.id}`, {
      identities: [{ type: "user", id: OTHER }],
    });
    expect(moved.status).toBe(422);
    expect(await list()).toEqual([ours]);
  });

  it("the default action's row is not a rule here", async () => {
    const row = await db.policyRuleV2.create({
      data: {
        scope: "organization",
        organizationId: ORG,
        status: "draft",
        generation: 0,
        priority: 1_000_000,
        isDefault: true,
        source: "custom",
        name: "Default Rule",
        action: "block",
      },
      select: { id: true },
    });
    expect(await list()).toEqual([]);
    for (const [method, body] of [
      ["GET", undefined],
      ["PATCH", { action: "allow" }],
      ["DELETE", undefined],
    ] as const) {
      const res = await call(method, `/${row.id}`, body);
      expect({ method, status: res.status }).toEqual({ method, status: 404 });
    }
    expect(
      await db.policyRuleV2.findUnique({
        where: { id: row.id },
        select: { action: true },
      }),
    ).toEqual({ action: "block" });
  });

  it("a change is audited by id and name, and tells the gateway", async () => {
    const rule = await create("audited");
    expect(flushed).toEqual([{ organizationId: ORG }]);
    flushed = [];
    expect(
      (await call("PATCH", `/${rule.id}`, { name: "renamed" })).status,
    ).toBe(200);
    expect(flushed).toEqual([{ organizationId: ORG }]);
    flushed = [];
    expect((await call("DELETE", `/${rule.id}`)).status).toBe(204);
    expect(flushed).toEqual([{ organizationId: ORG }]);
    expect(await auditRows(ORG)).toEqual([
      {
        action: "create",
        userId: OWNER,
        source: "api",
        metadata: { ruleId: rule.id, name: "audited" },
      },
      {
        action: "update",
        userId: OWNER,
        source: "api",
        metadata: { ruleId: rule.id },
      },
      {
        action: "delete",
        userId: OWNER,
        source: "api",
        metadata: { ruleId: rule.id },
      },
    ]);
    expect(await auditRows(OTHER_ORG)).toEqual([]);
    // A read is not audited and makes no gateway call.
    flushed = [];
    await list();
    expect(flushed).toEqual([]);
    expect(await auditRows(ORG)).toHaveLength(3);
  });

  it("refuses a rule that cannot be saved, and saves nothing", async () => {
    const base = { name: "bad", action: "block", targets: [host("bad")] };
    for (const body of [
      {},
      { ...base, name: "" },
      { ...base, action: "maybe" },
      { ...base, targets: [] },
      { name: "bad", action: "block" },
      { ...base, targets: [{ kind: "network", hostPattern: "" }] },
      { ...base, targets: [{ kind: "nothing" }] },
      { ...base, requireApproval: true },
      { ...base, action: "allow", rateLimit: 5 },
      { ...base, conditions: { repositories: ["a/b"] } },
      { ...base, identities: [{ type: "user", id: `${P}no-such-person` }] },
      // An organization rule is for people, never for one agent session.
      { ...base, identities: [{ type: "agentSession", id: `${P}a-session` }] },
      // A level is the organization's or the vault's: the stored word and
      // the older one are not /v2 words.
      ...["workspace", "project"].flatMap((level) => [
        {
          ...base,
          targets: [
            { kind: "app", provider: "github", connectionScope: level },
          ],
        },
        { ...base, targets: [{ kind: "secret", secretScope: level }] },
      ]),
    ]) {
      const res = await call("POST", "", body);
      expect({ body, status: res.status }).toEqual({ body, status: 422 });
    }
    expect(await stored(ORG)).toBe(0);
    expect(await auditRows(ORG)).toEqual([]);
    expect(flushed).toEqual([]);
    // A change that cannot be saved leaves the rule as it was.
    const rule = await create("kept");
    const before = await auditRows(ORG);
    flushed = [];
    for (const body of [
      {},
      { name: "" },
      { requireApproval: true },
      { targets: [] },
      { rateLimit: 5 },
    ]) {
      const res = await call("PATCH", `/${rule.id}`, body);
      expect({ body, status: res.status }).toEqual({ body, status: 422 });
    }
    expect(await list()).toEqual([rule]);
    expect(await enforced(ORG)).toEqual(["kept:block"]);
    expect(await auditRows(ORG)).toEqual(before);
    expect(flushed).toEqual([]);
  });

  it("needs a signed-in member, and a key that may manage", async () => {
    const rule = await create("guarded");
    const calls = [
      ["GET", "", undefined],
      ["POST", "", { name: "x", action: "block", targets: [host("x")] }],
      ["GET", `/${rule.id}`, undefined],
      ["PATCH", `/${rule.id}`, { name: "taken" }],
      ["DELETE", `/${rule.id}`, undefined],
    ] as const;
    for (const [method, path, body] of calls) {
      const res = await call(method, path, body, {});
      expect({ method, path, status: res.status }).toEqual({
        method,
        path,
        status: 401,
      });
    }
    const { createManagingKey } =
      await import("../../services/managing-key-service.js");
    const keyOf = async (permissions: ("manage" | "approve")[]) => {
      const key = await createManagingKey({
        organizationId: ORG,
        userId: OWNER,
        name: `k-${permissions.join("-")}`,
        permissions,
        expiresAt: null,
        createdVia: "api",
      });
      return { authorization: `Bearer ${key.token}` };
    };
    const approve = await keyOf(["approve"]);
    for (const [method, path, body] of calls) {
      const res = await call(method, path, body, approve);
      expect({ method, path, status: res.status }).toEqual({
        method,
        path,
        status: 403,
      });
    }
    expect(await list()).toEqual([rule]);
    // A managing key acts for its own organization.
    const manage = await keyOf(["manage"]);
    const byKey = await create("by-key", {}, manage);
    expect((await list(manage)).map((r) => r.name)).toEqual([
      "guarded",
      "by-key",
    ]);
    expect(
      (await call("DELETE", `/${byKey.id}`, undefined, manage)).status,
    ).toBe(204);
    expect(await stored(OTHER_ORG)).toBe(0);
  });

  describe("rules for chosen vaults", () => {
    const V2 = `${P}v2`;
    const SESSION = `${P}agent-session`;

    beforeEach(async () => {
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      await db.workspace.create({
        data: {
          id: V2,
          name: V2,
          organizationId: ORG,
          accessProfile: vaultAccessProfileCreate(ORG),
        },
      });
      await db.agentSession.create({
        data: {
          id: SESSION,
          organizationId: ORG,
          vaultId: V1,
          name: SESSION,
          tokenId: `${SESSION}-token`,
          secretHash: `${SESSION}-hash`,
          startedVia: "dashboard",
        },
      });
    });

    afterEach(async () => {
      await db.policyRuleV2.deleteMany({ where: { organizationId: ORG } });
      await db.agentSession.deleteMany({ where: { id: SESSION } });
      await db.workspace.deleteMany({ where: { id: V2 } });
    });

    /** The profile each vault answers to, as stored. */
    const profileOf = async (vaultId: string) =>
      (
        await db.accessProfileVault.findFirstOrThrow({
          where: { vaultId },
          select: { profileId: true },
        })
      ).profileId;

    /** The profiles a rule names in the enforced (newest published) set. */
    const publishedProfiles = async (name: string) => {
      const newest = await db.policyRuleV2.aggregate({
        where: {
          organizationId: ORG,
          scope: "organization",
          status: "published",
        },
        _max: { generation: true },
      });
      return (
        await db.policyRuleIdentity.findMany({
          where: {
            rule: {
              organizationId: ORG,
              name,
              status: "published",
              generation: newest._max.generation ?? -1,
            },
            profileId: { not: null },
          },
          select: { profileId: true },
        })
      ).map((row) => row.profileId);
    };

    it("names vaults by id, stores their profiles, and answers the vaults back", async () => {
      const rule = await create("two vaults", {
        identities: [
          { type: "vault", id: V1 },
          { type: "vault", id: V2 },
          { type: "vault", id: V1 },
        ],
      });
      expect(rule.identities).toEqual([
        { type: "vault", id: V1 },
        { type: "vault", id: V2 },
      ]);
      expect((await list())[0]?.identities).toEqual(rule.identities);
      const read = await call("GET", `/${rule.id}`);
      expect(((await read.json()) as OrgRule).identities).toEqual(
        rule.identities,
      );
      // Enforced on return: the published rule names both profiles.
      expect((await publishedProfiles("two vaults")).sort()).toEqual(
        [await profileOf(V1), await profileOf(V2)].sort(),
      );
      // No answer names a profile.
      expect(JSON.stringify(await list())).not.toContain(await profileOf(V1));
    });

    it("changes the vaults on /v2, where /v1 still refuses the edit", async () => {
      const rule = await create("chosen", {
        identities: [{ type: "vault", id: V1 }],
      });
      const v1 = await app.request(`/v1/org/policy/rules/${rule.id}`, {
        method: "PATCH",
        headers: { ...OURS, "content-type": "application/json" },
        body: JSON.stringify({ identities: [] }),
      });
      expect(v1.status).toBe(409);
      expect(await publishedProfiles("chosen")).toEqual([await profileOf(V1)]);

      const moved = await call("PATCH", `/${rule.id}`, {
        identities: [{ type: "vault", id: V2 }],
      });
      expect(moved.status).toBe(200);
      expect(((await moved.json()) as OrgRule).identities).toEqual([
        { type: "vault", id: V2 },
      ]);
      expect(await publishedProfiles("chosen")).toEqual([await profileOf(V2)]);

      // Back to every vault.
      const every = await call("PATCH", `/${rule.id}`, { identities: [] });
      expect(((await every.json()) as OrgRule).identities).toEqual([]);
      expect(await publishedProfiles("chosen")).toEqual([]);
      // An edit that leaves identities out keeps the vaults.
      await call("PATCH", `/${rule.id}`, {
        identities: [{ type: "vault", id: V1 }],
      });
      const renamed = await call("PATCH", `/${rule.id}`, { name: "chosen" });
      expect(((await renamed.json()) as OrgRule).identities).toEqual([
        { type: "vault", id: V1 },
      ]);
    });

    it("refuses another organization's vault and an unknown one alike, and saves nothing", async () => {
      const answers: unknown[] = [];
      for (const id of [OV, `${P}no-such-vault`]) {
        const res = await call("POST", "", {
          name: "foreign",
          action: "block",
          targets: [host("foreign")],
          identities: [{ type: "vault", id }],
        });
        expect(res.status).toBe(422);
        const body = (await res.json()) as {
          error: { code: string; message: string };
        };
        answers.push({ code: body.error.code, message: body.error.message });
      }
      // The same answer for both: it never says which one exists.
      expect(answers[0]).toEqual(answers[1]);
      expect(await stored(ORG)).toBe(0);

      const rule = await create("ours", {
        identities: [{ type: "vault", id: V1 }],
      });
      const res = await call("PATCH", `/${rule.id}`, {
        identities: [{ type: "vault", id: OV }],
      });
      expect(res.status).toBe(422);
      expect(await publishedProfiles("ours")).toEqual([await profileOf(V1)]);
      // The other organization's rules never show a vault of ours.
      expect(await list(THEIRS)).toEqual([]);

      // A row no write path makes: our rule naming the other organization's
      // vault. The answer never names that vault.
      await db.policyRuleIdentity.create({
        data: { ruleId: rule.id, profileId: await profileOf(OV) },
      });
      const read = (await list()).find((r) => r.id === rule.id);
      expect(read?.identities).toEqual([{ type: "vault", id: V1 }]);
    });

    it("refuses an identity that names one agent session, a real one too", async () => {
      const res = await call("POST", "", {
        name: "session",
        action: "block",
        targets: [host("session")],
        identities: [{ type: "agentSession", id: SESSION }],
      });
      expect(res.status).toBe(422);
      // Refused by the /v2 shape itself, before any service check.
      const refused = (await res.json()) as {
        error: { details: { field: string }[] };
      };
      expect(refused.error.details.map((d) => d.field)).toContain(
        "identities.0.type",
      );
      expect(await stored(ORG)).toBe(0);

      // Nor can a rule that exists be changed to name one.
      const made = await create("made");
      const patch = await call("PATCH", `/${made.id}`, {
        identities: [{ type: "agentSession", id: SESSION }],
      });
      expect(patch.status).toBe(422);
      const read = (await list()).find((r) => r.id === made.id);
      expect(read?.identities).toEqual([]);
    });
  });
});
