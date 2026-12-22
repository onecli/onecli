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
  vi,
} from "vitest";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * `/v2/approvals` in the public build, on REAL PostgreSQL: no access
 * checker, so every member uses every vault of their organization. The
 * gateway is a fetch stub that keeps held requests by vault and serves them
 * through its door for the api, as the gateway does: the api names a vault
 * and a person, and no key of anyone travels. What must hold in every
 * build: a caller reads and answers what waits on their organization's
 * vaults and on no other, a request is never answered through another
 * vault, a key needs its own permission for it, and no answer carries a
 * header or the body of a held request. Who may use which vault inside an
 * organization is in the private suite.
 */

const PROOF_URL = proofDatabaseUrl();

// Whether the gateway has a door for the api. The door is the only way the
// api reaches held approvals, so it is open unless a test shuts it.
const door = vi.hoisted(() => ({ open: true, secret: "" }));
vi.mock("../gateway-door", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway-door")>()),
  gatewayDoor: () =>
    door.open ? { origin: "http://gw-internal", secret: door.secret } : null,
}));
const P = "v2aprs-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const OWNER = `${P}owner`;
const MEMBER = `${P}member`;
const OTHER = `${P}other`;
const USERS = [OWNER, MEMBER, OTHER];
const V1 = `${P}v1`;
const V2 = `${P}v2`;
/** A vault with no agent session on it. */
const EMPTY = `${P}empty`;
const OV = `${P}ov`;
const VAULTS = [V1, V2, EMPTY, OV];
const A1 = `${P}a1`;
const A2 = `${P}a2`;
const OA = `${P}oa`;
const PLANTED = "PLANTED-VALUE-approvals-8e2f6a-do-not-leak";

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

interface Approval {
  id: string;
  vaultId: string;
  sessionId: string | null;
  sessionName: string | null;
  app: string | null;
  serviceId: string | null;
  tool: string | null;
  request: {
    method: string;
    host: string;
    path: string;
    action: string | null;
    details: { label: string; text: string }[];
  };
  createdAt: string | null;
  expiresAt: string | null;
  status: string;
}
interface Listed {
  data: Approval[];
  nextCursor: null;
  truncated: boolean;
}
interface Refusal {
  error: { code: string; message: string };
}

const session = (user: string, org: string) => ({
  authorization: `Bearer s-${user}`,
  "x-organization-id": org,
});

const get = (
  query = "",
  headers: Record<string, string> = session(OWNER, ORG),
) => app.request(`/v2/approvals${query}`, { headers });

const listed = async (
  query = "",
  headers: Record<string, string> = session(OWNER, ORG),
): Promise<Listed> => {
  const res = await get(query, headers);
  expect({ query, status: res.status }).toEqual({ query, status: 200 });
  return (await res.json()) as Listed;
};

const patch = (
  id: string,
  body: unknown,
  headers: Record<string, string> = session(OWNER, ORG),
) =>
  app.request(`/v2/approvals/${id}`, {
    method: "PATCH",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** A refusal without its request id, to compare two of them. */
const refusal = async (res: Response) => {
  const body = (await res.json()) as Refusal;
  return {
    status: res.status,
    code: body.error.code,
    message: body.error.message,
  };
};

/** A held request as the gateway answers it, values planted where a
 * header, a body or a preview would be. */
const held = (id: string, vault: string, session: string, minute: number) => ({
  id,
  workspaceId: vault,
  method: "POST",
  url: `https://api.example.com/things/${id}?view=full`,
  host: "api.example.com:443",
  path: `/things/${id}?view=full`,
  headers: { cookie: PLANTED, "x-custom": PLANTED },
  bodyPreview: PLANTED,
  rawBody: { text: PLANTED, truncated: false, binary: false },
  summary: {
    action: "Create thing",
    details: [{ label: "Name", value: `thing ${id}` }],
  },
  app: "example",
  ruleId: null,
  alwaysAllowTool: null,
  session: { id: session, name: `bot-${session}` },
  createdAt: `2026-01-01T00:${String(minute).padStart(2, "0")}:00Z`,
  expiresAt: `2026-01-01T00:${String(minute + 3).padStart(2, "0")}:00Z`,
});

/** The stub gateway's state. */
let pending: ReturnType<typeof held>[] = [];
let gatewayDown = false;
const calls: { kind: "list" | "decide"; vault: string | null }[] = [];
const decisions: { id: string; vault: string | null; decision: string }[] = [];
/** Calls that came through the door: who was named, and what was sent. */
const doorCalls: {
  url: string;
  user: string;
  vault: string;
  headers: Record<string, string>;
}[] = [];
/** People the stub gateway refuses, as its own live check would. */
const refusedByGateway = new Set<string>();

/**
 * The door, as the gateway serves it: the secret proves the api, and the
 * gateway itself checks the named person against the named vault.
 */
const throughDoor = async (
  url: string,
  init: RequestInit | undefined,
): Promise<Response | null> => {
  const { pathname, searchParams } = new URL(url);
  const match = pathname.match(
    /^\/internal\/approvals\/(?:(pending)|([^/]+)\/decision)$/,
  );
  if (!match) return null;
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  if (headers["x-gateway-secret"] !== door.secret) {
    return new Response("{}", { status: 401 });
  }
  const body = match[1]
    ? {
        workspaceId: searchParams.get("workspaceId"),
        userId: searchParams.get("userId"),
      }
    : (JSON.parse(String(init?.body)) as Record<string, string | null>);
  const vault = body.workspaceId ?? "";
  const user = body.userId ?? "";
  doorCalls.push({ url, user, vault, headers });
  calls.push({ kind: match[1] ? "list" : "decide", vault });
  const member = await db.organizationMember.findFirst({
    where: {
      userId: user,
      status: { not: "suspended" },
      organization: { workspaces: { some: { id: vault } } },
    },
    select: { userId: true },
  });
  if (!member || refusedByGateway.has(user)) {
    return new Response("{}", { status: 403 });
  }
  if (match[1]) {
    return new Response(
      JSON.stringify({
        requests: pending.filter((row) => row.workspaceId === vault),
      }),
    );
  }
  const id = decodeURIComponent(match[2] ?? "");
  const row = pending.find((p) => p.id === id && p.workspaceId === vault);
  if (!row) return new Response("{}", { status: 404 });
  decisions.push({ id, vault, decision: body.decision ?? "" });
  pending = pending.filter((p) => p !== row);
  return new Response(JSON.stringify({ success: true }));
};

/** Calls to the gateway's keyed approval routes. The api has no key to
 * send, so there must never be one. */
const keyedCalls: string[] = [];

const stubGateway = () =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (gatewayDown) return new Response("down", { status: 502 });
    const internal = await throughDoor(url, init);
    if (internal) return internal;
    if (url.includes("/v1/approvals/")) {
      keyedCalls.push(url);
      return new Response("{}", { status: 401 });
    }
    return new Response("{}", { status: 404 });
  });

/** Key rows of the suite's people, of any kind. A call for an approval
 * must never make one. */
const keysMade = () =>
  db.managingKey.count({ where: { userId: { in: USERS } } });

describe.skipIf(!PROOF_URL)("/v2/approvals (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    // Test values, in parts so the file holds no key-shaped literal.
    process.env.OAUTH_STATE_SECRET = [
      "pg-proof-cursor-secret",
      "0123456789",
    ].join("-");
    process.env.CREDENTIAL_PEPPER_SECRET ??= [
      "pg-proof-credential-pepper",
      "0123456789ab",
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
    const workspaceId = { in: VAULTS };
    await db.auditLog.deleteMany({
      where: { OR: [{ workspaceId }, { userId: { in: USERS } }] },
    });
    await db.managingKey.deleteMany({ where: { userId: { in: USERS } } });
    // Deleting a vault deletes its agent sessions with it.
    await db.workspace.deleteMany({ where: { id: workspaceId } });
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
    pending = [];
    gatewayDown = false;
    calls.length = 0;
    decisions.length = 0;
    doorCalls.length = 0;
    keyedCalls.length = 0;
    refusedByGateway.clear();
    door.open = true;
    // Built here, 40 characters, so no key-shaped literal sits in the file.
    door.secret = "pg-door-".repeat(5);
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
      [EMPTY, ORG],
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
    // Each session has a starter who can use its vault: a held call
    // waits only while its session works.
    for (const [id, vault, org, starter] of [
      [A1, V1, ORG, OWNER],
      [A2, V2, ORG, OWNER],
      [OA, OV, OTHER_ORG, OTHER],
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
          startedByUserId: starter,
        },
      });
    }
    pending = [
      held("ap-1", V1, A1, 1),
      held("ap-2", V2, A2, 2),
      held("ap-3", V1, A1, 3),
      held("ap-o", OV, OA, 4),
    ];
    stubGateway();
  });

  afterEach(() => {
    // Whatever the case, the api never went to a keyed route.
    expect(keyedCalls).toEqual([]);
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (db) await clean();
    await db?.$disconnect();
  });

  it("lists what waits on one vault, and holds no header or body", async () => {
    const res = await get(`?vault=${V1}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(PLANTED);
    expect(text).not.toContain("cookie");
    expect(text).not.toContain("rawBody");
    expect(text).not.toContain("bodyPreview");
    expect(text).not.toContain("oc_");
    const body = JSON.parse(text) as Listed;
    expect(body.nextCursor).toBeNull();
    expect(body.truncated).toBe(false);
    expect(body.data.map((row) => row.id)).toEqual(["ap-3", "ap-1"]);
    expect(body.data[0]).toEqual({
      id: "ap-3",
      vaultId: V1,
      sessionId: A1,
      sessionName: `bot-${A1}`,
      app: "example",
      serviceId: null,
      tool: null,
      request: {
        method: "POST",
        host: "api.example.com:443",
        path: "/things/ap-3?view=full",
        action: "Create thing",
        details: [{ label: "Name", text: "thing ap-3" }],
      },
      createdAt: "2026-01-01T00:03:00Z",
      expiresAt: "2026-01-01T00:06:00Z",
      status: "pending",
    });
    expect(calls).toEqual([{ kind: "list", vault: V1 }]);
  });

  it("with no vault named, asks each vault of the organization that has an agent session", async () => {
    const own = [
      ["ap-3", V1],
      ["ap-2", V2],
      ["ap-1", V1],
    ];
    const owner = await listed();
    expect(owner.data.map((row) => [row.id, row.vaultId])).toEqual(own);
    // The vault with no session was not asked about, nor the other
    // organization's.
    expect(calls.map((call) => call.vault).sort()).toEqual([V1, V2]);
    const member = await listed("", session(MEMBER, ORG));
    expect(member.data.map((row) => [row.id, row.vaultId])).toEqual(own);
    // The other organization reads its own, and nothing of this one.
    const other = await listed("", session(OTHER, OTHER_ORG));
    expect(other.data.map((row) => row.id)).toEqual(["ap-o"]);
  });

  it("another organization's vault is 404: the gateway is not asked and no key is made", async () => {
    const unknown = await refusal(await get(`?vault=${P}no-such-vault`));
    expect(unknown.status).toBe(404);
    for (const [vault, user, org] of [
      [OV, OWNER, ORG],
      [OV, MEMBER, ORG],
      [V1, OTHER, OTHER_ORG],
    ] as const) {
      const res = await get(`?vault=${vault}`, session(user, org));
      const text = await res.clone().text();
      expect(text).not.toContain("ap-");
      // The same answer as a vault that does not exist.
      expect({ vault, user, ...(await refusal(res)) }).toEqual({
        vault,
        user,
        ...unknown,
      });
      const answer = await patch(
        vault === OV ? "ap-o" : "ap-1",
        { decision: "approve", vault },
        session(user, org),
      );
      expect({ vault, user, ...(await refusal(answer)) }).toEqual({
        vault,
        user,
        ...unknown,
      });
    }
    expect(calls).toEqual([]);
    expect(decisions).toEqual([]);
    expect(await keysMade()).toBe(0);
    expect(pending).toHaveLength(4);
  });

  it("a row the gateway answers for another vault is dropped", async () => {
    // A gateway that answers too much: the row names V2, asked for V1.
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ requests: [held("ap-x", V2, A2, 9)] })),
    );
    expect((await listed(`?vault=${V1}`)).data).toEqual([]);
  });

  it("with no door for the api, a call is refused as unavailable and nothing is sent", async () => {
    // No address the secret may go to, or no usable secret. There is no
    // key of the caller to go by instead, so nothing reaches the gateway.
    door.open = false;
    const { NO_GATEWAY_DOOR_MESSAGE } =
      await import("../../services/gateway-approvals.js");
    const unavailable = {
      status: 503,
      code: "unavailable",
      message: NO_GATEWAY_DOOR_MESSAGE,
    };
    expect(await refusal(await get(`?vault=${V1}`))).toEqual(unavailable);
    expect(await refusal(await get())).toEqual(unavailable);
    expect(
      await refusal(await patch("ap-1", { decision: "approve", vault: V1 })),
    ).toEqual(unavailable);
    expect(
      await refusal(
        await patch(
          "ap-2",
          { decision: "deny", vault: V2 },
          session(MEMBER, ORG),
        ),
      ),
    ).toEqual(unavailable);
    // Not one outbound call, by the door or by any other route.
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(decisions).toEqual([]);
    expect(pending).toHaveLength(4);
    expect(await keysMade()).toBe(0);
    // A vault of another organization is still 404, never 503: the fence
    // comes before the door.
    expect((await get(`?vault=${OV}`)).status).toBe(404);

    // Positive control: the same calls with the door open.
    door.open = true;
    expect((await listed(`?vault=${V1}`)).data.map((row) => row.id)).toEqual([
      "ap-3",
      "ap-1",
    ]);
    const approved = await patch("ap-1", { decision: "approve", vault: V1 });
    expect(approved.status).toBe(200);
    expect(decisions).toEqual([{ id: "ap-1", vault: V1, decision: "approve" }]);
  });

  describe("with a door for the api at the gateway", () => {
    beforeEach(() => {
      door.open = true;
    });

    const keyAudits = () =>
      db.auditLog.count({
        where: { userId: { in: USERS }, resource: "api-key" },
      });

    it("lists and answers by naming the caller, and makes no key", async () => {
      const body = await listed(`?vault=${V1}`);
      expect(body.data.map((row) => row.id)).toEqual(["ap-3", "ap-1"]);
      const approved = await patch("ap-1", { decision: "approve", vault: V1 });
      expect(approved.status).toBe(200);
      expect(await approved.json()).toEqual({
        id: "ap-1",
        vaultId: V1,
        status: "approved",
      });
      const denied = await patch(
        "ap-2",
        { decision: "deny", vault: V2 },
        session(MEMBER, ORG),
      );
      expect(denied.status).toBe(200);
      expect(decisions).toEqual([
        { id: "ap-1", vault: V1, decision: "approve" },
        { id: "ap-2", vault: V2, decision: "deny" },
      ]);

      // Each call named the vault it was checked against and the caller.
      // An answer reads what is held first, to know whose call it is, and
      // then decides.
      expect(doorCalls.map((call) => [call.user, call.vault])).toEqual([
        [OWNER, V1],
        [OWNER, V1],
        [OWNER, V1],
        [MEMBER, V2],
        [MEMBER, V2],
      ]);
      // The secret travelled, and nothing of a person: no key was sent,
      // and none was made or read for it.
      for (const call of doorCalls) {
        expect(call.url.startsWith("http://gw-internal/internal/")).toBe(true);
        expect(call.headers["x-gateway-secret"]).toBe(door.secret);
        expect(call.headers.authorization).toBeUndefined();
        expect(call.headers.cookie).toBeUndefined();
      }
      expect(calls).toHaveLength(doorCalls.length);
      expect(await keysMade()).toBe(0);
      expect(await keyAudits()).toBe(0);
    });

    it("with no vault named, asks each vault in the caller's name", async () => {
      const owner = await listed();
      expect(owner.data.map((row) => [row.id, row.vaultId])).toEqual([
        ["ap-3", V1],
        ["ap-2", V2],
        ["ap-1", V1],
      ]);
      expect(doorCalls.map((call) => call.vault).sort()).toEqual([V1, V2]);
      expect(doorCalls.every((call) => call.user === OWNER)).toBe(true);
      const other = await listed("", session(OTHER, OTHER_ORG));
      expect(other.data.map((row) => row.id)).toEqual(["ap-o"]);
      expect(await keysMade()).toBe(0);
    });

    it("a vault the caller cannot see is refused before the gateway is asked", async () => {
      const unknown = await refusal(await get(`?vault=${P}no-such-vault`));
      expect(unknown.status).toBe(404);
      const foreign = await get(`?vault=${OV}`);
      expect({ ...(await refusal(foreign)) }).toEqual(unknown);
      const answer = await patch("ap-o", { decision: "approve", vault: OV });
      expect({ ...(await refusal(answer)) }).toEqual(unknown);
      expect(doorCalls).toEqual([]);
      expect(decisions).toEqual([]);
    });

    it("a request is never answered through another vault", async () => {
      const crossed = await refusal(
        await patch("ap-2", { decision: "approve", vault: V1 }),
      );
      const unknown = await refusal(
        await patch("ap-none", { decision: "approve", vault: V1 }),
      );
      expect(crossed.status).toBe(404);
      expect(crossed).toEqual(unknown);
      expect(decisions).toEqual([]);
      expect(doorCalls.every((call) => call.vault === V1)).toBe(true);
    });

    it("a person the gateway refuses decides nothing, and no key is tried instead", async () => {
      refusedByGateway.add(OWNER);
      const res = await patch("ap-1", { decision: "approve", vault: V1 });
      expect(res.status).toBe(403);
      // The list cannot be read either. It is not an empty list.
      expect((await get(`?vault=${V1}`)).status).toBe(503);
      expect(decisions).toEqual([]);
      expect(pending.map((row) => row.id)).toContain("ap-1");
      // Only the door was asked: no call went to the keyed routes.
      expect(calls).toHaveLength(doorCalls.length);
      expect(await keysMade()).toBe(0);
    });

    it("a gateway that refuses the api's secret answers 503, and no key is tried instead", async () => {
      const real = door.secret;
      // The api holds another secret than the gateway's.
      vi.restoreAllMocks();
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const sent = new Headers(init?.headers).get("x-gateway-secret");
        calls.push({ kind: "list", vault: String(input) });
        return new Response("{}", { status: sent === `${real}x` ? 200 : 401 });
      });
      expect((await get(`?vault=${V1}`)).status).toBe(503);
      const res = await patch("ap-1", { decision: "approve", vault: V1 });
      expect(res.status).toBe(503);
      // The answer stops at its own read of what is held: with no
      // answer about whose call it is, the gateway is not told to decide.
      expect(calls.map((call) => call.vault)).toEqual([
        expect.stringContaining("/internal/approvals/pending"),
        expect.stringContaining("/internal/approvals/pending"),
      ]);
      expect(await keysMade()).toBe(0);
    });

    it("answers 503 when the gateway does not answer", async () => {
      gatewayDown = true;
      expect((await get(`?vault=${V1}`)).status).toBe(503);
      const res = await patch("ap-1", { decision: "approve", vault: V1 });
      expect(res.status).toBe(503);
      expect(decisions).toEqual([]);
      expect(await keysMade()).toBe(0);
    });
  });

  it("a request is never answered through another vault", async () => {
    // ap-2 waits on V2. Sent with V1, it is 404, the same answer as an id
    // that never existed.
    const crossed = await refusal(
      await patch("ap-2", { decision: "approve", vault: V1 }),
    );
    const unknown = await refusal(
      await patch("ap-none", { decision: "approve", vault: V1 }),
    );
    expect(crossed.status).toBe(404);
    expect(crossed).toEqual(unknown);
    // The other organization's request, named with a vault of this one.
    const foreign = await refusal(
      await patch("ap-o", { decision: "approve", vault: V1 }),
    );
    expect(foreign).toEqual(unknown);
    expect(decisions).toEqual([]);
    expect(pending.map((row) => row.id)).toEqual([
      "ap-1",
      "ap-2",
      "ap-3",
      "ap-o",
    ]);
    // Every call that reached the gateway named V1.
    expect(calls.every((call) => call.vault === V1)).toBe(true);
  });

  describe("a held call whose agent session no longer works (F17)", () => {
    const OVER = "This agent session is over, so its held call was dropped.";
    const PAUSED =
      "This agent session is paused, so its held call cannot be answered.";
    const NO_SERVICE =
      "This agent session no longer has this service, so its held call was dropped.";
    const KEY = `${P}key-1`;
    const SECRET = `${P}secret`;
    const SOURCE = `${P}source`;

    afterEach(async () => {
      await db.secret.deleteMany({ where: { id: SECRET } });
      await db.vaultConnection.deleteMany({ where: { id: SOURCE } });
    });

    /**
     * Each way the session of ap-1 and ap-3 stops, as the product does it.
     * A third member names the answer when it is not OVER: a paused session
     * comes back, so its held call is not said to be over.
     */
    const STOPS: [string, () => Promise<unknown>, string?][] = [
      [
        "a person ended it",
        () =>
          db.agentSession.update({
            where: { id: A1 },
            data: { endedAt: new Date(), endedByUserId: OWNER },
          }),
      ],
      [
        "it ran out",
        () =>
          db.agentSession.update({
            where: { id: A1 },
            data: { expiresAt: new Date(Date.now() - 1_000) },
          }),
      ],
      [
        "the key that started it was revoked",
        async () => {
          // A key of the owner started it. The key is then turned off,
          // through the one write that does it.
          await db.managingKey.create({
            data: {
              id: KEY,
              organizationId: ORG,
              userId: OWNER,
              secretHash: `${KEY}-hash`,
              name: "starter",
              permissions: ["manage"],
              createdVia: "api",
            },
          });
          await db.agentSession.update({
            where: { id: A1 },
            data: { startedVia: "key", startedByKeyId: KEY },
          });
          const { turnOffKeysInTx } =
            await import("../../services/agent-session-end.js");
          await db.$transaction((tx) =>
            turnOffKeysInTx(tx, { id: KEY, organizationId: ORG }, new Date()),
          );
          // The row has done its work: the suite counts keys below to
          // show an answer makes none.
          await db.managingKey.delete({ where: { id: KEY } });
        },
      ],
      [
        "its starter was removed from the organization",
        async () => {
          await db.agentSession.update({
            where: { id: A1 },
            data: { startedByUserId: MEMBER },
          });
          const { endSessionsOfUserInOrgInTx } =
            await import("../../services/agent-session-end.js");
          await db.$transaction((tx) =>
            endSessionsOfUserInOrgInTx(tx, ORG, MEMBER, new Date()),
          );
        },
      ],
      [
        "its starter's account is gone",
        async () => {
          await db.agentSession.update({
            where: { id: A1 },
            data: { startedByUserId: MEMBER },
          });
          await db.organizationMember.deleteMany({
            where: { userId: MEMBER },
          });
          await db.user.delete({ where: { id: MEMBER } });
        },
      ],
      [
        "its starter is suspended, so can no longer use the vault",
        async () => {
          await db.agentSession.update({
            where: { id: A1 },
            data: { startedByUserId: MEMBER },
          });
          await db.organizationMember.update({
            where: {
              organizationId_userId: { organizationId: ORG, userId: MEMBER },
            },
            data: { status: "suspended" },
          });
        },
        PAUSED,
      ],
      [
        "the session is deleted",
        () => db.agentSession.delete({ where: { id: A1 } }),
      ],
    ];

    it("control: while the session works, the call is listed and an approval releases it", async () => {
      expect((await listed(`?vault=${V1}`)).data.map((row) => row.id)).toEqual([
        "ap-3",
        "ap-1",
      ]);
      const res = await patch("ap-1", { vault: V1, decision: "approve" });
      expect(res.status).toBe(200);
      expect(decisions).toEqual([
        { id: "ap-1", vault: V1, decision: "approve" },
      ]);
    });

    it("a session paused and working again before the gateway let its call go: the call can be answered", async () => {
      await db.agentSession.update({
        where: { id: A1 },
        data: { startedByUserId: MEMBER },
      });
      const member = {
        organizationId_userId: { organizationId: ORG, userId: MEMBER },
      };
      await db.organizationMember.update({
        where: member,
        data: { status: "suspended" },
      });
      const refused = await patch("ap-1", { vault: V1, decision: "approve" });
      expect(await refusal(refused)).toEqual({
        status: 409,
        code: "conflict",
        message: PAUSED,
      });
      expect(decisions).toEqual([]);
      await db.organizationMember.update({
        where: member,
        data: { status: "active" },
      });
      const res = await patch("ap-1", { vault: V1, decision: "approve" });
      expect(res.status).toBe(200);
      expect(decisions).toEqual([
        { id: "ap-1", vault: V1, decision: "approve" },
      ]);
    });

    it.each(STOPS)(
      "%s: not listed, and approve, deny and always allow are 409 with nothing released",
      async (_how, stop, message = OVER) => {
        await stop();

        // Not waiting on that vault, and not in the list of every vault.
        expect((await listed(`?vault=${V1}`)).data).toEqual([]);
        expect((await listed()).data.map((row) => row.id)).toEqual(["ap-2"]);

        calls.length = 0;
        for (const decision of ["approve", "deny", "always_allow"]) {
          const res = await patch("ap-1", { vault: V1, decision });
          expect({ decision, ...(await refusal(res)) }).toEqual({
            decision,
            status: 409,
            code: "conflict",
            message,
          });
        }
        // The gateway was read and never told to decide: the call is
        // still held there, for the gateway's own guard to drop.
        expect(calls.filter((call) => call.kind === "decide")).toEqual([]);
        expect(decisions).toEqual([]);
        expect(pending.map((row) => row.id)).toContain("ap-1");
        expect(await keysMade()).toBe(0);
      },
    );

    it("a held call that names no session, a session of another vault, or another organization's session, is over too", async () => {
      pending = [
        Object.assign(held("ap-n", V1, A1, 5), { session: null }),
        // A2 is a live session, on V2.
        held("ap-x", V1, A2, 6),
        // OA is a live session of the other organization. A session row
        // cannot name a vault of another organization (the table's own
        // key on vault and organization), so this is the one way a held
        // call of this vault can name a foreign session.
        held("ap-y", V1, OA, 7),
        held("ap-1", V1, A1, 1),
      ];
      expect((await listed(`?vault=${V1}`)).data.map((row) => row.id)).toEqual([
        "ap-1",
      ]);
      for (const id of ["ap-n", "ap-x", "ap-y"]) {
        const res = await patch(id, { vault: V1, decision: "approve" });
        expect({ id, ...(await refusal(res)) }).toEqual({
          id,
          status: 409,
          code: "conflict",
          message: OVER,
        });
      }
      expect(decisions).toEqual([]);
    });

    it("a held call for a service taken out of the session is not listed, and is 409", async () => {
      await db.secret.create({
        data: {
          id: SECRET,
          name: SECRET,
          type: "generic",
          hostPattern: "api.example.com",
          valueSource: "inline",
          encryptedValue: `enc:${SECRET}`,
          scope: "workspace",
          workspaceId: V1,
        },
      });
      // Named as the gateway names a held call's service: by the app tool
      // an Always allow would change.
      pending = [
        Object.assign(held("ap-s", V1, A1, 5), {
          alwaysAllowTool: { serviceId: SECRET, toolId: "things.list" },
        }),
        Object.assign(held("ap-t", V1, A1, 6), {
          alwaysAllowTool: { serviceId: SECRET, toolId: "things.create" },
        }),
        held("ap-1", V1, A1, 1),
      ];

      // The session does not have the service.
      expect((await listed(`?vault=${V1}`)).data.map((row) => row.id)).toEqual([
        "ap-1",
      ]);
      for (const id of ["ap-s", "ap-t"]) {
        for (const decision of ["approve", "deny"]) {
          const res = await patch(id, { vault: V1, decision });
          expect({ id, decision, ...(await refusal(res)) }).toEqual({
            id,
            decision,
            status: 409,
            code: "conflict",
            message: NO_SERVICE,
          });
        }
      }
      expect(decisions).toEqual([]);

      // Control: with the service in the session, both wait and one is
      // released.
      await db.agentSessionAccess.create({
        data: { organizationId: ORG, sessionId: A1, secretId: SECRET },
      });
      expect((await listed(`?vault=${V1}`)).data.map((row) => row.id)).toEqual([
        "ap-t",
        "ap-s",
        "ap-1",
      ]);
      const res = await patch("ap-s", { vault: V1, decision: "approve" });
      expect(res.status).toBe(200);
      expect(decisions).toEqual([
        { id: "ap-s", vault: V1, decision: "approve" },
      ]);
    });

    it("an old row naming a secret manager does not stand in for a service", async () => {
      // Left by an earlier build, which gave sessions sources: no read
      // counts it now.
      await db.vaultConnection.create({
        data: {
          id: SOURCE,
          workspaceId: V1,
          provider: "bitwarden",
          status: "connected",
        },
      });
      await db.agentSessionAccess.create({
        data: { organizationId: ORG, sessionId: A1, externalSourceId: SOURCE },
      });
      pending = [
        Object.assign(held("ap-s", V1, A1, 5), {
          alwaysAllowTool: {
            serviceId: `${P}from-the-source`,
            toolId: "things.list",
          },
        }),
      ];
      expect((await listed(`?vault=${V1}`)).data.map((row) => row.id)).toEqual(
        [],
      );
      const res = await patch("ap-s", { vault: V1, decision: "approve" });
      expect(await refusal(res)).toEqual({
        status: 409,
        code: "conflict",
        message: NO_SERVICE,
      });
      expect(decisions).toEqual([]);
    });
  });

  it("refuses a body it does not know, before the gateway is asked", async () => {
    for (const body of [
      { decision: "approve" },
      { vault: V1 },
      { decision: "maybe", vault: V1 },
      { decision: "approve", vault: "" },
    ]) {
      const res = await patch("ap-1", body);
      expect({ body, status: res.status }).toEqual({ body, status: 422 });
    }
    for (const query of ["?status=approved", "?status="]) {
      expect((await get(query)).status).toBe(422);
    }
    expect(calls).toEqual([]);
  });

  it("answers 503 when the gateway does not answer", async () => {
    gatewayDown = true;
    expect((await get(`?vault=${V1}`)).status).toBe(503);
    const res = await patch("ap-1", { decision: "approve", vault: V1 });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("502");
    expect(decisions).toEqual([]);
  });

  it("a key needs the approve permission, and approve alone manages nothing", async () => {
    const { createManagingKey } =
      await import("../../services/managing-key-service.js");
    const keyOf = async (permissions: ("manage" | "approve")[]) => {
      const made = await createManagingKey({
        organizationId: ORG,
        userId: OWNER,
        name: `k-${permissions.join("-")}`,
        permissions,
        expiresAt: null,
        createdVia: "api",
      });
      return { authorization: `Bearer ${made.token}` };
    };
    const manage = await keyOf(["manage"]);
    const approve = await keyOf(["approve"]);
    // Without approve: refused on both calls, and the gateway unasked.
    expect((await get(`?vault=${V1}`, manage)).status).toBe(403);
    expect(
      (await patch("ap-1", { decision: "approve", vault: V1 }, manage)).status,
    ).toBe(403);
    expect(calls).toEqual([]);
    expect(decisions).toEqual([]);
    // With approve only: both calls answer.
    const body = await listed(`?vault=${V1}`, approve);
    expect(body.data.map((row) => row.id)).toEqual(["ap-3", "ap-1"]);
    const res = await patch("ap-1", { decision: "deny", vault: V1 }, approve);
    expect(res.status).toBe(200);
    // It still stops at the organization's edge.
    expect((await get(`?vault=${OV}`, approve)).status).toBe(404);
    // And nothing else answers it.
    for (const path of ["/v2/vaults", "/v2/agent-sessions", "/v2/activity"]) {
      const other = await app.request(path, { headers: approve });
      expect({ path, status: other.status }).toEqual({ path, status: 403 });
    }
    // The control: the managing key reads those.
    expect((await app.request("/v2/vaults", { headers: manage })).status).toBe(
      200,
    );
  });

  it("needs a signed-in member of the organization named", async () => {
    expect((await app.request("/v2/approvals")).status).toBe(401);
    expect((await get("", session(OWNER, OTHER_ORG))).status).toBe(401);
    await db.organizationMember.updateMany({
      where: { organizationId: ORG, userId: MEMBER },
      data: { status: "suspended" },
    });
    const suspended = await get("", session(MEMBER, ORG));
    expect(suspended.status).not.toBe(200);
    const answer = await patch(
      "ap-1",
      { decision: "approve", vault: V1 },
      session(MEMBER, ORG),
    );
    expect(answer.status).not.toBe(200);
    expect(calls).toEqual([]);
    expect(decisions).toEqual([]);
  });
});
