// No edition pin: it runs in both CI lanes. A stand-in access checker (any
// member may use any vault of their organization) keeps one law in both.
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
import { oldKeyToken, seedOldKey } from "../../testing/old-key.js";

/**
 * `GET /v2/agents/me` and `GET /v2/agents/me/items` on REAL PostgreSQL,
 * through the real HTTP stack: which credential opens them, what an agent
 * reads, that it never reads past its own vault or organization, and that
 * no answer carries a value.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();
const P = "agmeproof-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const USER = `${P}user`;
const OTHER = `${P}other`;
const VAULT = `${P}v`;
const VAULT2 = `${P}v2`;
const OTHER_VAULT = `${P}ov`;
const SECRET = `${P}secret`;
const SECRET2 = `${P}secret2`;
const OTHER_SECRET = `${P}other-secret`;
const CONN = `${P}conn`;
const OLD_AGENT = `${P}old-agent`;
const OLD_TOKEN = `aoc_${OLD_AGENT}`;
/** Stands in for every stored value: no answer may carry it. */
const PLANTED = "planted-value-9f3c1b7e2a";
const ONE_MESSAGE = "Invalid API key or token.";
const ME = "/agents/me";
const ITEMS = "/agents/me/items";
const CHECK = "/agents/me/check";
// Built here, 40 characters, so no key-shaped literal sits in the file.
const INTERNAL_SECRET = "pg-proof".repeat(5);
const GATEWAY = "http://gateway.internal.test";

/** What the stand-in gateway answers a check with, and what it was sent. */
const gateway: {
  answer: () => Response;
  sent: { headers: Headers; body: unknown }[];
} = {
  answer: () => new Response("{}", { status: 200 }),
  sent: [],
};

const gatewayJson = (status: number, body: unknown, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers });

const pepper = vi.hoisted(() => ({ on: true }));
vi.mock("../credentials", async (importOriginal) => {
  const real = await importOriginal<typeof import("../credentials")>();
  return {
    ...real,
    canHashCredentials: () => pepper.on && real.canHashCredentials(),
  };
});

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let credentials: typeof import("../credentials.js");
let agentAuth: typeof import("../../services/agent-auth.js");
let selfService: typeof import("../../services/agent-self-service.js");
let itemService: typeof import("../../services/item-service.js");
let documentText: () => string;

interface CallOptions {
  /** A bearer credential. Unset: the session of `user`. */
  bearer?: string;
  user?: string;
  org?: string;
  headers?: Record<string, string>;
  /** The whole Authorization header, as is. null: none. */
  authorization?: string | null;
}

const call = async (
  method: string,
  path: string,
  body?: unknown,
  options: CallOptions = {},
) => {
  const authorization =
    options.authorization !== undefined
      ? options.authorization
      : options.bearer
        ? `Bearer ${options.bearer}`
        : `Bearer s-${options.user ?? USER}`;
  const res = await app.request(path.startsWith("/v1") ? path : `/v2${path}`, {
    method,
    headers: {
      ...(authorization === null ? {} : { authorization }),
      ...(options.bearer || options.authorization !== undefined
        ? {}
        : { "x-organization-id": options.org ?? ORG }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...options.headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, text: await res.text() };
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const field = (v: unknown, name: string): unknown =>
  isRecord(v) ? v[name] : undefined;

const text = (v: unknown, name: string): string => {
  const value = field(v, name);
  if (typeof value !== "string") throw new Error(`no ${name} in the answer`);
  return value;
};

interface Connected {
  id: string;
  credential: string;
}

/** Connects a new agent to a vault, as a signed-in person. */
const connect = async (
  vault = VAULT,
  name = "bot",
  user = USER,
  org = ORG,
  extra: Record<string, unknown> = {},
): Promise<Connected> => {
  const res = await call(
    "POST",
    "/agents",
    { vaultId: vault, name, ...extra },
    { user, org },
  );
  expect(res.status).toBe(201);
  const body: unknown = JSON.parse(res.text);
  return { id: text(body, "id"), credential: text(body, "credential") };
};

interface Page {
  data: Record<string, unknown>[];
  nextCursor: string | null;
}

const page = (res: { status: number; text: string }): Page => {
  expect(res.status).toBe(200);
  const body: unknown = JSON.parse(res.text);
  const data = field(body, "data");
  const nextCursor = field(body, "nextCursor");
  if (!Array.isArray(data) || !data.every(isRecord)) {
    throw new Error("no data in the answer");
  }
  if (nextCursor !== null && typeof nextCursor !== "string") {
    throw new Error("no nextCursor in the answer");
  }
  return { data, nextCursor };
};

const idsOf = (p: Page): unknown[] => p.data.map((item) => item.id);

const items = async (credential: string, query = ""): Promise<Page> =>
  page(
    await call("GET", `${ITEMS}${query}`, undefined, { bearer: credential }),
  );

const errorOf = (res: { text: string }) => {
  const error = field(JSON.parse(res.text), "error");
  return { code: field(error, "code"), message: field(error, "message") };
};

const secretOf = (token: string) => token.split("_")[3] ?? "";

describe.skipIf(!PROOF_URL)("/v2/agents/me (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    // Signs list cursors. Built here: no key-shaped literal in the file.
    process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
    // The api's way to the gateway. Every call out of this process is
    // answered here: nothing leaves it.
    process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
    process.env.GATEWAY_INTERNAL_URL = GATEWAY;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url !== `${GATEWAY}/internal/check`) {
          return new Response("{}", { status: 200 });
        }
        const raw = init?.body;
        const body: unknown = typeof raw === "string" ? JSON.parse(raw) : null;
        gateway.sent.push({ headers: new Headers(init?.headers), body });
        return gateway.answer();
      }),
    );
    ({ db } = await import("@onecli/db"));
    credentials = await import("../credentials.js");
    agentAuth = await import("../../services/agent-auth.js");
    selfService = await import("../../services/agent-self-service.js");
    itemService = await import("../../services/item-service.js");
    ({ openApiDocumentText: documentText } = await import("./document.js"));
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    initSessionEnforcer(async () => null);
    // A stand-in for the build's own limits, set through the slot's test
    // seam so both lanes ask it. Connecting an agent asks it first.
    const { initResourceHooks } = await import("../../providers/index.js");
    initResourceHooks({
      beforeCreateAgent: async () => {},
      beforeCreateSecret: async () => {},
      beforeCreateWorkspace: async () => {},
      workspaceLimit: async () => ({
        current: 0,
        limit: Infinity,
        plan: "none",
      }),
    });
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
    await db.auditLog.deleteMany({ where: { userId: { in: [USER, OTHER] } } });
    await db.idempotencyKey.deleteMany({ where: { organizationId: orgs } });
    await db.managingKey.deleteMany({ where: { organizationId: orgs } });
    await db.policyRuleV2.deleteMany({
      where: { workspaceId: { in: vaults } },
    });
    await db.secret.deleteMany({ where: { workspaceId: { in: vaults } } });
    await db.appConnection.deleteMany({
      where: { workspaceId: { in: vaults } },
    });
    await db.agent.deleteMany({ where: { workspaceId: { in: vaults } } });
    await db.accessProfile.deleteMany({ where: { organizationId: orgs } });
    await db.workspace.deleteMany({ where: { id: { in: vaults } } });
    await db.organizationMember.deleteMany({
      where: { organizationId: orgs },
    });
    await db.user.deleteMany({ where: { id: { in: [USER, OTHER] } } });
    await db.organization.deleteMany({ where: { id: orgs } });
  };

  const secret = (id: string, vault: string, host: string, at: string) =>
    db.secret.create({
      data: {
        id,
        workspaceId: vault,
        name: `${id}-name`,
        type: "generic",
        encryptedValue: PLANTED,
        hostPattern: host,
        injectionConfig: { headerName: "x-key", valueFormat: PLANTED },
        metadata: { note: PLANTED },
        createdAt: new Date(at),
      },
    });

  beforeEach(async () => {
    pepper.on = true;
    gateway.sent = [];
    gateway.answer = () =>
      gatewayJson(200, { decision: "allowed", reason: "The rules allow it." });
    await clean();
    const { vaultAccessProfileCreate } =
      await import("../../services/access-profile-service.js");
    const seeds: [string, string, string[]][] = [
      [ORG, USER, [VAULT, VAULT2]],
      [OTHER_ORG, OTHER, [OTHER_VAULT]],
    ];
    for (const [org, user, vaults] of seeds) {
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
      for (const vault of vaults) {
        await db.workspace.create({
          data: {
            id: vault,
            name: `${vault}-name`,
            organizationId: org,
            accessProfile: vaultAccessProfileCreate(org),
          },
        });
      }
    }
    await secret(SECRET, VAULT, "api.example.com", "2026-01-01T00:00:00Z");
    await secret(SECRET2, VAULT2, "two.example.com", "2026-01-02T00:00:00Z");
    await secret(
      OTHER_SECRET,
      OTHER_VAULT,
      "other.example.com",
      "2026-01-03T00:00:00Z",
    );
    await db.appConnection.create({
      data: {
        id: CONN,
        workspaceId: VAULT,
        provider: "github",
        credentials: PLANTED,
        metadata: { token: PLANTED },
        connectedAt: new Date("2026-01-04T00:00:00Z"),
      },
    });
    // An agent from before 3.0: it has no credential, and the old token
    // below is stored nowhere.
    await db.agent.create({
      data: {
        id: OLD_AGENT,
        workspaceId: VAULT,
        name: "old-timer",
        identifier: "old-timer",
      },
    });
  });

  afterAll(async () => {
    if (db) await clean();
    const { initResourceHooks } = await import("../../providers/index.js");
    initResourceHooks(null);
    vi.unstubAllGlobals();
    await db?.$disconnect();
  });

  describe("which credential opens them", () => {
    it("an agent's own credential opens both calls", async () => {
      const agent = await connect();
      for (const path of [ME, ITEMS]) {
        const res = await call("GET", path, undefined, {
          bearer: agent.credential,
        });
        expect({ path, status: res.status }).toEqual({ path, status: 200 });
      }
    });

    it("a managing key is 401 with the one message", async () => {
      await connect();
      const made = credentials.makeCredential("key");
      await db.managingKey.create({
        data: {
          organizationId: ORG,
          userId: USER,
          tokenId: made.tokenId,
          secretHash: made.secretHash,
          name: "manager",
          permissions: ["manage"],
          createdVia: "dashboard",
        },
      });
      // The key itself works where a person's key belongs.
      expect(
        (await call("GET", "/vaults", undefined, { bearer: made.token }))
          .status,
      ).toBe(200);
      for (const path of [ME, ITEMS]) {
        const res = await call("GET", path, undefined, { bearer: made.token });
        expect({ path, status: res.status, ...errorOf(res) }).toEqual({
          path,
          status: 401,
          code: "unauthenticated",
          message: ONE_MESSAGE,
        });
      }
    });

    it("an older key of a person is 401 with the one message", async () => {
      const older = oldKeyToken("2a");
      await seedOldKey({
        key: older,
        userId: USER,
        organizationId: ORG,
        workspaceId: VAULT,
      });
      expect(
        (
          await call("GET", `/v1/agents/${OLD_AGENT}`, undefined, {
            bearer: older,
            headers: { "x-workspace-id": VAULT },
          })
        ).status,
      ).toBe(200);
      for (const path of [ME, ITEMS]) {
        const res = await call("GET", path, undefined, { bearer: older });
        expect({ path, status: res.status, ...errorOf(res) }).toEqual({
          path,
          status: 401,
          code: "unauthenticated",
          message: ONE_MESSAGE,
        });
      }
    });

    it("a vault's connect token is 401 with the one message", async () => {
      const made = await call("POST", `/vaults/${VAULT}/connect-token`);
      expect(made.status).toBe(201);
      const token = text(JSON.parse(made.text), "connectToken");
      for (const path of [ME, ITEMS]) {
        const res = await call("GET", path, undefined, { bearer: token });
        expect({ path, status: res.status, ...errorOf(res) }).toEqual({
          path,
          status: 401,
          code: "unauthenticated",
          message: ONE_MESSAGE,
        });
      }
    });

    it("an old agent token is 401 with the one message", async () => {
      for (const path of [ME, ITEMS]) {
        const res = await call("GET", path, undefined, {
          authorization: `Bearer ${OLD_TOKEN}`,
        });
        expect({ path, status: res.status, ...errorOf(res) }).toEqual({
          path,
          status: 401,
          code: "unauthenticated",
          message: ONE_MESSAGE,
        });
      }
    });

    it("a signed-in person, and no credential at all, are 401 with the one message", async () => {
      // The session itself works where a person belongs.
      expect((await call("GET", "/vaults")).status).toBe(200);
      for (const path of [ME, ITEMS]) {
        for (const authorization of [`Bearer s-${USER}`, null]) {
          const res = await call("GET", path, undefined, {
            authorization,
            headers: { "x-organization-id": ORG },
          });
          expect({ path, status: res.status, ...errorOf(res) }).toEqual({
            path,
            status: 401,
            code: "unauthenticated",
            message: ONE_MESSAGE,
          });
        }
      }
    });

    it("a wrong secret, an unknown id and a credential of another shape are 401", async () => {
      const agent = await connect();
      const [prefix, kind, id, secretPart] = agent.credential.split("_");
      const flipped = `${secretPart?.startsWith("a") ? "b" : "a"}${secretPart?.slice(1)}`;
      const unknownId = id?.startsWith("a")
        ? `b${id.slice(1)}`
        : `a${id?.slice(1)}`;
      for (const bearer of [
        `${prefix}_${kind}_${id}_${flipped}`,
        `${prefix}_${kind}_${unknownId}_${secretPart}`,
        `${agent.credential}x`,
        `${prefix}_${kind}_${id}`,
      ]) {
        const res = await call("GET", ME, undefined, { bearer });
        expect({ status: res.status, ...errorOf(res) }).toEqual({
          status: 401,
          code: "unauthenticated",
          message: ONE_MESSAGE,
        });
      }
    });

    it("a stopped credential is 401", async () => {
      const agent = await connect();
      await db.agentCredential.updateMany({
        where: { agentId: agent.id },
        data: { revokedAt: new Date() },
      });
      const res = await call("GET", ME, undefined, {
        bearer: agent.credential,
      });
      expect({ status: res.status, ...errorOf(res) }).toEqual({
        status: 401,
        code: "unauthenticated",
        message: ONE_MESSAGE,
      });
    });

    it("an expired credential is 401, and one not yet expired is not", async () => {
      const agent = await connect();
      await db.agentCredential.updateMany({
        where: { agentId: agent.id },
        data: { expiresAt: new Date(Date.now() + 60_000) },
      });
      expect(
        (await call("GET", ME, undefined, { bearer: agent.credential })).status,
      ).toBe(200);
      await db.agentCredential.updateMany({
        where: { agentId: agent.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const res = await call("GET", ME, undefined, {
        bearer: agent.credential,
      });
      expect({ status: res.status, ...errorOf(res) }).toEqual({
        status: 401,
        code: "unauthenticated",
        message: ONE_MESSAGE,
      });
    });

    it("is 401 when the server cannot hash", async () => {
      const agent = await connect();
      pepper.on = false;
      const res = await call("GET", ME, undefined, {
        bearer: agent.credential,
      });
      expect(res.status).toBe(401);
    });

    it("a credential that names an agent of another organization is 401", async () => {
      const agent = await connect();
      // A row that should never exist: the other organization's credential
      // pointing at this organization's agent.
      const made = credentials.makeCredential("agent");
      await db.agentCredential.updateMany({
        where: { agentId: agent.id },
        data: { revokedAt: new Date() },
      });
      await db.agentCredential.create({
        data: {
          organizationId: OTHER_ORG,
          agentId: agent.id,
          tokenId: made.tokenId,
          secretHash: made.secretHash,
          createdVia: "session",
          createdBy: OTHER,
        },
      });
      expect(
        await agentAuth.authenticateAgentCredential(made.token),
      ).toBeNull();
      for (const path of [ME, ITEMS]) {
        const res = await call("GET", path, undefined, { bearer: made.token });
        expect({ path, status: res.status }).toEqual({ path, status: 401 });
      }
    });

    it("an agent with no access record is 401", async () => {
      const agent = await connect();
      await db.agentProfile.deleteMany({ where: { agentId: agent.id } });
      const res = await call("GET", ITEMS, undefined, {
        bearer: agent.credential,
      });
      expect(res.status).toBe(401);
    });

    it("an agent whose access record is another vault's is 401, and never reads that vault", async () => {
      const agent = await connect();
      const other = await db.accessProfileVault.findFirstOrThrow({
        where: { vaultId: VAULT2 },
      });
      await db.agentProfile.updateMany({
        where: { agentId: agent.id },
        data: { profileId: other.profileId },
      });
      for (const path of [ME, ITEMS]) {
        const res = await call("GET", path, undefined, {
          bearer: agent.credential,
        });
        expect({ path, status: res.status }).toEqual({ path, status: 401 });
        expect(res.text).not.toContain(SECRET2);
      }
    });
  });

  describe("what an agent reads", () => {
    it("who it is: its name, its vault and where it sends its calls", async () => {
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const agent = await connect(VAULT, "reader", USER, ORG, { expiresAt });
      const res = await call("GET", ME, undefined, {
        bearer: agent.credential,
      });
      expect(res.status).toBe(200);
      const { agentProxyAddress } = await import("../public-origins.js");
      expect(JSON.parse(res.text)).toEqual({
        id: agent.id,
        name: "reader",
        vault: { id: VAULT, name: `${VAULT}-name` },
        runtime: "linux",
        provider: null,
        expiresAt,
        gateway: { address: agentProxyAddress(), scheme: "http" },
      });
    });

    it("over TLS: its gateway and every example call say https and the TLS address", async () => {
      vi.stubEnv("ONECLI_AGENT_PROXY_ADDRESS", "gw.example.test:10255");
      vi.stubEnv("ONECLI_AGENT_PROXY_SCHEME", "https");
      vi.stubEnv("ONECLI_AGENT_PROXY_TLS_ADDRESS", "gw.example.test:443");
      try {
        const agent = await connect();
        const me = await call("GET", ME, undefined, {
          bearer: agent.credential,
        });
        expect(JSON.parse(me.text)).toMatchObject({
          gateway: { address: "gw.example.test:443", scheme: "https" },
        });
        const put = await call("PUT", `/items/${SECRET}/permissions`, {
          item: "allow",
        });
        expect(put.status).toBe(200);
        const listed = await items(agent.credential);
        expect(listed.data.find((i) => i.id === SECRET)?.example).toBe(
          'curl --proxy "https://x:$ONECLI_AGENT_CREDENTIAL@gw.example.test:443" https://api.example.com/',
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("the items of its vault, newest first, with what each allows", async () => {
      const agent = await connect();
      const writes: [string, { item: string }][] = [
        [SECRET, { item: "allow" }],
        [CONN, { item: "never" }],
      ];
      for (const [id, body] of writes) {
        const put = await call("PUT", `/items/${id}/permissions`, body);
        expect({ id, status: put.status }).toEqual({ id, status: 200 });
      }
      const { agentProxyAddress } = await import("../public-origins.js");
      const listed = await items(agent.credential);
      expect(listed.nextCursor).toBeNull();
      expect(listed.data).toEqual([
        {
          id: CONN,
          kind: "app",
          name: "GitHub",
          service: "github",
          hosts: expect.arrayContaining(["api.github.com"]),
          allows: [],
          needsApproval: false,
          state: "working",
          example: expect.stringContaining("$ONECLI_AGENT_CREDENTIAL"),
        },
        {
          id: SECRET,
          kind: "api_key",
          name: `${SECRET}-name`,
          service: null,
          hosts: ["api.example.com"],
          allows: ["read", "write"],
          needsApproval: false,
          state: "working",
          example: `curl --proxy "http://x:$ONECLI_AGENT_CREDENTIAL@${agentProxyAddress()}" https://api.example.com/`,
        },
      ]);
    });

    it("an item with no permission set allows nothing", async () => {
      const agent = await connect();
      const listed = await items(agent.credential);
      expect(listed.data.map((item) => item.allows)).toEqual([[], []]);
    });

    it("an app that must sign in again reads as needs_reconnecting", async () => {
      const agent = await connect();
      await db.appConnection.update({
        where: { id: CONN },
        data: { reauthRequiredAt: new Date() },
      });
      const listed = await items(agent.credential);
      expect(listed.data.map((item) => [item.id, item.state])).toEqual([
        [CONN, "needs_reconnecting"],
        [SECRET, "working"],
      ]);
    });

    it("pages through both kinds of item, one at a time", async () => {
      const agent = await connect();
      const first = await items(agent.credential, "?limit=1");
      expect(idsOf(first)).toEqual([CONN]);
      expect(first.nextCursor).not.toBeNull();
      const second = await items(
        agent.credential,
        `?limit=1&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
      );
      expect(idsOf(second)).toEqual([SECRET]);
      expect(second.nextCursor).toBeNull();
    });
  });

  describe("the fences", () => {
    it("an agent lists its own vault's items and no other vault's", async () => {
      const one = await connect(VAULT, "one");
      const two = await connect(VAULT2, "two");
      expect(idsOf(await items(one.credential))).toEqual([CONN, SECRET]);
      expect(idsOf(await items(two.credential))).toEqual([SECRET2]);
    });

    it("a deleted item is left out of an agent's items, both kinds, and comes back on restore", async () => {
      const agent = await connect(VAULT, "deleted");
      const at = new Date();
      await db.secret.update({
        where: { id: SECRET },
        data: { deletedAt: at },
      });
      await db.appConnection.update({
        where: { id: CONN },
        data: { deletedAt: at },
      });
      const listed = await call("GET", ITEMS, undefined, {
        bearer: agent.credential,
      });
      expect(idsOf(JSON.parse(listed.text) as Page)).toEqual([]);
      expect(listed.text).not.toContain(SECRET);
      expect(listed.text).not.toContain(CONN);
      await db.secret.update({
        where: { id: SECRET },
        data: { deletedAt: null },
      });
      expect(idsOf(await items(agent.credential))).toEqual([SECRET]);
    });

    it("an agent lists nothing of another organization", async () => {
      const mine = await connect(VAULT, "mine");
      const theirs = await connect(OTHER_VAULT, "theirs", OTHER, OTHER_ORG);
      expect(idsOf(await items(theirs.credential))).toEqual([OTHER_SECRET]);
      const listed = await call("GET", ITEMS, undefined, {
        bearer: mine.credential,
      });
      expect(listed.text).not.toContain(OTHER_SECRET);
      expect(listed.text).not.toContain(SECRET2);
      const me = await call("GET", ME, undefined, {
        bearer: theirs.credential,
      });
      expect(field(field(JSON.parse(me.text), "vault"), "id")).toBe(
        OTHER_VAULT,
      );
    });

    it("nothing in the request picks another vault, agent or organization", async () => {
      const agent = await connect(VAULT, "fixed");
      const other = await connect(VAULT2, "elsewhere");
      const plain = await call("GET", ITEMS, undefined, {
        bearer: agent.credential,
      });
      const me = await call("GET", ME, undefined, { bearer: agent.credential });
      const query = `?vault=${VAULT2}&vaultId=${VAULT2}&agent=${other.id}&organizationId=${OTHER_ORG}`;
      const headers = {
        "x-workspace-id": VAULT2,
        "x-organization-id": OTHER_ORG,
        "x-agent-id": other.id,
      };
      const steered = await call("GET", `${ITEMS}${query}`, undefined, {
        bearer: agent.credential,
        headers,
      });
      expect(steered.status).toBe(200);
      expect(steered.text).toBe(plain.text);
      expect(idsOf(page(steered))).toEqual([CONN, SECRET]);
      const steeredMe = await call("GET", `${ME}${query}`, undefined, {
        bearer: agent.credential,
        headers,
      });
      expect(steeredMe.text).toBe(me.text);
    });

    it("a cursor of one agent's list is refused on another vault's list", async () => {
      const one = await connect(VAULT, "one");
      const two = await connect(VAULT2, "two");
      const first = await items(one.credential, "?limit=1");
      const cursor = encodeURIComponent(first.nextCursor ?? "");
      const res = await call(
        "GET",
        `${ITEMS}?limit=1&cursor=${cursor}`,
        undefined,
        {
          bearer: two.credential,
        },
      );
      expect(res.status).toBe(400);
      expect(res.text).not.toContain(SECRET);
    });

    it("the reads themselves refuse a vault outside the organization they are given", async () => {
      const agent = await connect();
      const principal = await agentAuth.authenticateAgentCredential(
        agent.credential,
      );
      if (!principal) throw new Error("the credential did not check out");
      expect(principal).toMatchObject({
        agentId: agent.id,
        organizationId: ORG,
        vaultId: VAULT,
      });
      const first = { after: null, take: 10 };
      // This organization's vault, read as the other organization: nothing.
      const crossed = { ...principal, organizationId: OTHER_ORG };
      expect(await itemService.readVaultItems(OTHER_ORG, VAULT, first)).toEqual(
        [],
      );
      expect(await selfService.listAgentItems(crossed, first)).toEqual([]);
      await expect(selfService.getAgentSelf(crossed)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      // Another vault of the same organization, which is not the agent's.
      await expect(
        selfService.getAgentSelf({ ...principal, vaultId: VAULT2 }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      // The same reads, uncrossed, do find the rows.
      expect(
        (await itemService.readVaultItems(ORG, VAULT, first)).map(
          (item) => item.view.id,
        ),
      ).toEqual([CONN, SECRET]);
    });
  });

  describe("never a value", () => {
    it("no answer of these calls holds a stored value, a credential or its hash", async () => {
      const agent = await connect();
      const put = await call("PUT", `/items/${SECRET}/permissions`, {
        item: "allow",
      });
      expect(put.status).toBe(200);
      const row = await db.agentCredential.findFirstOrThrow({
        where: { agentId: agent.id },
      });
      const first = await items(agent.credential, "?limit=1");
      const paths = [
        ME,
        ITEMS,
        `${ITEMS}?limit=1`,
        `${ITEMS}?limit=1&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
        `${ITEMS}?limit=100`,
      ];
      for (const path of paths) {
        const res = await call("GET", path, undefined, {
          bearer: agent.credential,
        });
        expect({ path, status: res.status }).toEqual({ path, status: 200 });
        expect(res.text).not.toContain(PLANTED);
        expect(res.text).not.toContain("oc_agent_");
        expect(res.text).not.toContain(secretOf(agent.credential));
        expect(res.text).not.toContain(row.secretHash);
        expect(res.text).not.toContain(row.tokenId);
        expect(res.text).not.toContain("aoc_");
        expect(res.text.toLowerCase()).not.toContain("encrypted");
        expect(res.text).not.toContain("valueFormat");
      }
      // The planted value is really stored on the rows these calls read.
      expect(
        (await db.secret.findFirstOrThrow({ where: { id: SECRET } }))
          .encryptedValue,
      ).toBe(PLANTED);
      expect(
        (await db.appConnection.findFirstOrThrow({ where: { id: CONN } }))
          .credentials,
      ).toBe(PLANTED);
    });

    it("a refusal never repeats the credential that was sent", async () => {
      const agent = await connect();
      await db.agentCredential.updateMany({
        where: { agentId: agent.id },
        data: { revokedAt: new Date() },
      });
      for (const path of [ME, ITEMS]) {
        const res = await call("GET", path, undefined, {
          bearer: agent.credential,
        });
        expect(res.status).toBe(401);
        expect(res.text).not.toContain(secretOf(agent.credential));
        expect(res.text).not.toContain("oc_agent_");
      }
    });
  });

  describe("asking what would happen to a call", () => {
    const CALL = { method: "GET", url: "https://api.example.com/v1/things" };
    const check = (credential: string, body: unknown = CALL) =>
      call("POST", CHECK, body, { bearer: credential });

    it("passes on the gateway's answer, and nothing the answer should not hold", async () => {
      const agent = await connect();
      gateway.answer = () =>
        gatewayJson(200, {
          decision: "needs_approval",
          reason: "A rule holds this request for a person's approval.",
          item: { id: SECRET, kind: "secret", value: PLANTED },
          rule: { id: null, name: "ask first", note: PLANTED },
          value: PLANTED,
        });
      const res = await check(agent.credential);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({
        decision: "needs_approval",
        item: { id: SECRET },
        rule: { id: null, name: "ask first" },
        reason: "A rule holds this request for a person's approval.",
        code: null,
      });
      expect(res.text).not.toContain(PLANTED);
    });

    it("passes on a usage limit's refusal with its code and words", async () => {
      const agent = await connect();
      gateway.answer = () =>
        gatewayJson(200, {
          decision: "blocked",
          reason: "The limit is used up. It refills next month.",
          code: "limit_used_up",
          limit: 7,
        });
      const res = await check(agent.credential);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({
        decision: "blocked",
        item: null,
        rule: null,
        reason: "The limit is used up. It refills next month.",
        code: "limit_used_up",
      });
    });

    it("names the agent from its credential, never from the request", async () => {
      const mine = await connect(VAULT, "mine");
      const theirs = await connect(OTHER_VAULT, "theirs", OTHER, OTHER_ORG);
      const res = await check(mine.credential, {
        method: "post",
        url: CALL.url,
        agentId: theirs.id,
        organizationId: OTHER_ORG,
        vaultId: OTHER_VAULT,
      });
      expect(res.status).toBe(200);
      expect(gateway.sent.map((s) => s.body)).toEqual([
        {
          organizationId: ORG,
          agentId: mine.id,
          method: "POST",
          url: CALL.url,
        },
      ]);
      // The api proves itself with its own secret. The agent's credential
      // does not travel.
      const headers = gateway.sent[0]?.headers;
      expect(headers?.get("x-gateway-secret")).toBe(INTERNAL_SECRET);
      expect(headers?.get("authorization")).toBeNull();
      expect(JSON.stringify(gateway.sent[0]?.body)).not.toContain(
        secretOf(mine.credential),
      );
    });

    it("only an agent's own credential opens it, and the gateway is not asked otherwise", async () => {
      await connect();
      const refused = [
        await call("POST", CHECK, CALL),
        await call("POST", CHECK, CALL, { bearer: OLD_TOKEN }),
        await call("POST", CHECK, CALL, { authorization: null }),
        await call("POST", CHECK, CALL, {
          bearer: credentials.makeCredential("agent").token,
        }),
      ];
      expect(refused.map((r) => r.status)).toEqual([401, 401, 401, 401]);
      expect(refused.map((r) => errorOf(r).message)).toEqual(
        refused.map(() => ONE_MESSAGE),
      );
      expect(gateway.sent).toEqual([]);
    });

    it("is 503 unknown, never a decision, when the gateway did not decide", async () => {
      const agent = await connect();
      const answers: (() => Response)[] = [
        () =>
          gatewayJson(503, {
            decision: "unknown",
            reason: "The agent's rules could not be read.",
          }),
        () => gatewayJson(500, { decision: "allowed", reason: "x" }),
        () => gatewayJson(404, { decision: "allowed", reason: "x" }),
        () => gatewayJson(200, { decision: "yes", reason: "x" }),
        () => {
          throw new TypeError("connection refused");
        },
      ];
      const seen: unknown[] = [];
      for (const answer of answers) {
        gateway.answer = answer;
        const res = await check(agent.credential);
        seen.push([res.status, field(JSON.parse(res.text), "decision")]);
      }
      expect(seen).toEqual(answers.map(() => [503, "unknown"]));
    });

    it("passes on a throttle as 429 with the wait", async () => {
      const agent = await connect();
      gateway.answer = () => gatewayJson(429, {}, { "retry-after": "21" });
      const res = await app.request(`/v2${CHECK}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent.credential}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(CALL),
      });
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("21");
      expect(errorOf({ text: await res.text() }).code).toBe("rate_limited");
    });

    it("refuses a call it cannot read before asking the gateway", async () => {
      const agent = await connect();
      const bodies: unknown[] = [
        {},
        { method: "GET" },
        { method: "GET", url: "api.example.com/v1" },
        { method: "GET", url: "ftp://api.example.com/v1" },
        { method: "GE T", url: CALL.url },
        { method: "", url: CALL.url },
      ];
      for (const body of bodies) {
        const res = await check(agent.credential, body);
        expect([body, res.status]).toEqual([body, 422]);
      }
      expect(gateway.sent).toEqual([]);
      // An address the gateway itself cannot read is the same answer.
      gateway.answer = () => gatewayJson(400, { error: { code: "X" } });
      expect((await check(agent.credential)).status).toBe(422);
    });

    it("takes no Idempotency-Key: an answer is never stored and replayed", async () => {
      const agent = await connect();
      const res = await call("POST", CHECK, CALL, {
        bearer: agent.credential,
        headers: { "idempotency-key": "once" },
      });
      expect(res.status).toBe(400);
      expect(gateway.sent).toEqual([]);
    });
  });

  describe("an agent's credential on every other call", () => {
    interface Operation {
      method: string;
      path: string;
    }

    /**
     * Every `/v2` call that needs a credential, but for the agent's own two.
     * Those are left out by their path, never by what they declare, so a
     * person's call that was opened to agents by mistake stays in the walk.
     */
    const otherV2Calls = (): Operation[] => {
      const doc: unknown = JSON.parse(documentText());
      const paths = field(doc, "paths");
      if (!isRecord(paths)) throw new Error("no paths in the document");
      const out: Operation[] = [];
      for (const [path, operations] of Object.entries(paths)) {
        if (!isRecord(operations)) continue;
        if (path === `/v2${ME}` || path === `/v2${ITEMS}`) continue;
        if (path === `/v2${CHECK}`) continue;
        for (const [method, operation] of Object.entries(operations)) {
          const security = field(operation, "security");
          if (!Array.isArray(security) || security.length === 0) continue;
          out.push({ method: method.toUpperCase(), path });
        }
      }
      return out;
    };

    it("every /v2 call for a person or a connect token refuses it, 403 person_required", async () => {
      const agent = await connect(VAULT, "narrow");
      const calls = otherV2Calls();
      // The walk is over the real list: it holds each group's calls.
      for (const prefix of [
        "/v2/keys",
        "/v2/me",
        "/v2/vaults",
        "/v2/items",
        "/v2/agents",
      ]) {
        expect(
          calls.filter((c) => c.path.startsWith(prefix)).length,
        ).toBeGreaterThan(0);
      }
      expect(calls.some((c) => c.path.startsWith("/v2/agents/me"))).toBe(false);
      const before = await db.agent.count({ where: { workspaceId: VAULT } });
      for (const { method, path } of calls) {
        const concrete = path
          .replace("/v2", "")
          .replace("/vaults/{id}", `/vaults/${VAULT}`)
          .replace("/items/{id}", `/items/${SECRET}`)
          .replace("/agents/{id}", `/agents/${agent.id}`)
          .replace("{id}", VAULT);
        const res = await call(
          method,
          concrete,
          method === "GET" || method === "DELETE" ? undefined : {},
          { bearer: agent.credential, headers: { "x-workspace-id": VAULT } },
        );
        expect({ method, path, status: res.status }).toEqual({
          method,
          path,
          status: 403,
        });
        expect({ path, code: res.text.includes("person_required") }).toEqual({
          path,
          code: true,
        });
      }
      expect(await db.agent.count({ where: { workspaceId: VAULT } })).toBe(
        before,
      );
      expect(await db.secret.count({ where: { id: SECRET } })).toBe(1);
    });

    it("every /v1 group for a person refuses it", async () => {
      const agent = await connect(VAULT, "narrow");
      const paths = [
        "/v1/agents",
        "/v1/secrets",
        "/v1/user",
        "/v1/apps",
        "/v1/connections",
        "/v1/vaults",
        "/v1/counts",
        "/v1/skill/gateway",
        "/v1/workspaces",
        "/v1/org",
        "/v1/org/secrets",
        "/v1/org/connections",
      ];
      for (const path of paths) {
        const res = await call("GET", path, undefined, {
          bearer: agent.credential,
          headers: { "x-workspace-id": VAULT },
        });
        expect({ path, status: res.status }).toEqual({ path, status: 403 });
      }
    });
  });
});
