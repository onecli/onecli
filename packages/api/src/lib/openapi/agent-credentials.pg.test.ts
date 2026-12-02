// No edition pin: it runs in both CI lanes. A stand-in access checker (any
// member may use any vault of their organization, but for the ones this
// suite denies) keeps one law in both. The real checker is private.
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
 * `POST /v2/agents` on REAL PostgreSQL, through the real HTTP stack: both
 * ways to connect an agent (a vault's connect token, a person), the
 * credential shown once and stored hashed, the expiry window, the name
 * rule, and what each token family can and cannot reach.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();
const P = "agcrproof-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const USER = `${P}user`;
const OTHER = `${P}other`;
const VAULT = `${P}v`;
const VAULT2 = `${P}v2`;
const BARE_VAULT = `${P}bare`;
const OTHER_VAULT = `${P}ov`;
const OLD_AGENT = `${P}old-agent`;
const OTHER_AGENT = `${P}other-agent`;
const CREDENTIAL_SHAPE = /^oc_agent_[a-z2-7]{12}_[0-9A-Za-z]{43}$/;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// Every line the API's logger writes, at every level.
const logLines = vi.hoisted((): string[] => []);
vi.mock("../logger", async () => {
  const { default: pino } = await import("pino");
  return {
    logger: pino(
      { level: "trace" },
      { write: (line: string) => void logLines.push(line) },
    ),
  };
});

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
let service: typeof import("../../services/agent-credential-service.js");
let connectAuth: typeof import("../../services/connect-token-auth.js");

const denied = new Set<string>();

/** The build's limit on agents, as a switch: a stand-in for the real one. */
const limit = { reached: false };

interface CallOptions {
  /** A bearer credential. Unset: the session of `user`. */
  bearer?: string;
  user?: string;
  org?: string;
  headers?: Record<string, string>;
  /** The whole Authorization header, as is. */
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

interface Created {
  id: string;
  name: string;
  vaultId: string;
  runtime: string | null;
  createdAt: string;
  expiresAt: string | null;
  credential: string;
}

const isCreated = (v: unknown): v is Created =>
  typeof v === "object" &&
  v !== null &&
  "credential" in v &&
  typeof v.credential === "string" &&
  "id" in v &&
  typeof v.id === "string";

const created = (res: { status: number; text: string }): Created => {
  expect(res.status).toBe(201);
  const body: unknown = JSON.parse(res.text);
  if (!isCreated(body)) throw new Error("not a created agent");
  return body;
};

const makeConnectToken = async (vault = VAULT, user = USER, org = ORG) => {
  const res = await call("POST", `/vaults/${vault}/connect-token`, undefined, {
    user,
    org,
  });
  expect(res.status).toBe(201);
  const body: unknown = JSON.parse(res.text);
  if (
    typeof body !== "object" ||
    body === null ||
    !("connectToken" in body) ||
    typeof body.connectToken !== "string"
  ) {
    throw new Error("no connect token in the answer");
  }
  return body.connectToken;
};

const makeKey = async (name: string, permissions: string[]) => {
  const made = credentials.makeCredential("key");
  const row = await db.managingKey.create({
    data: {
      organizationId: ORG,
      userId: USER,
      tokenId: made.tokenId,
      secretHash: made.secretHash,
      name,
      permissions,
      createdVia: "dashboard",
    },
  });
  return { token: made.token, id: row.id };
};

const agentsIn = (vault: string) =>
  db.agent.count({ where: { workspaceId: vault } });

const idOf = (token: string) => token.split("_")[2] ?? "";
const secretOf = (token: string) => token.split("_")[3] ?? "";

/** One field of a refusal's `error` object, whatever the body's shape. */
const errorField = (text: string, name: string): unknown => {
  const body: unknown = JSON.parse(text);
  if (typeof body !== "object" || body === null || !("error" in body)) {
    return undefined;
  }
  const error: unknown = body.error;
  return typeof error === "object" && error !== null && name in error
    ? Reflect.get(error, name)
    : undefined;
};

describe.skipIf(!PROOF_URL)("POST /v2/agents (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    // Signs list cursors. Built here: no key-shaped literal in the file.
    process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200 })),
    );
    ({ db } = await import("@onecli/db"));
    credentials = await import("../credentials.js");
    service = await import("../../services/agent-credential-service.js");
    connectAuth = await import("../../services/connect-token-auth.js");
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    initSessionEnforcer(async () => null);
    // A stand-in for the build's own limit on agents, set through the
    // slot's test seam so both lanes ask it. A build's own limits are
    // installed on the hosted edition only, and have their own suite.
    const { initResourceHooks } = await import("../../providers/index.js");
    const { ServiceError } = await import("../../services/errors.js");
    initResourceHooks({
      beforeCreateAgent: async () => {
        if (limit.reached) {
          throw new ServiceError("FORBIDDEN", "Agent limit reached.");
        }
      },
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
    await db.auditLog.deleteMany({ where: { userId: { in: [USER, OTHER] } } });
    await db.idempotencyKey.deleteMany({ where: { organizationId: orgs } });
    await db.managingKey.deleteMany({ where: { organizationId: orgs } });
    await db.policyRuleV2.deleteMany({
      where: { workspaceId: { in: vaults } },
    });
    await db.secret.deleteMany({ where: { workspaceId: { in: vaults } } });
    await db.agent.deleteMany({ where: { workspaceId: { in: vaults } } });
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
    limit.reached = false;
    pepper.on = true;
    logLines.length = 0;
    await clean();
    const { vaultAccessProfileCreate } =
      await import("../../services/access-profile-service.js");
    for (const [org, user, vaults] of [
      [ORG, USER, [VAULT, VAULT2]],
      [OTHER_ORG, OTHER, [OTHER_VAULT]],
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
      for (const vault of vaults) {
        await db.workspace.create({
          data: {
            id: vault,
            name: vault,
            organizationId: org,
            accessProfile: vaultAccessProfileCreate(org),
          },
        });
      }
    }
    // An agent from before 3.0: no credential and no profile row.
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

  describe("with the vault's connect token", () => {
    it("makes one agent on the token's vault and shows its credential once", async () => {
      const token = await makeConnectToken();
      const agent = created(
        await call(
          "POST",
          "/agents",
          { name: "qa-box", runtime: "docker" },
          { bearer: token },
        ),
      );
      expect(agent).toMatchObject({
        name: "qa-box",
        vaultId: VAULT,
        runtime: "docker",
        expiresAt: null,
      });
      expect(agent.credential).toMatch(CREDENTIAL_SHAPE);

      const row = await db.agent.findUniqueOrThrow({
        where: { id: agent.id },
        include: { credentials: true, profile: true },
      });
      expect(row.workspaceId).toBe(VAULT);
      const link = await db.accessProfileVault.findFirstOrThrow({
        where: { vaultId: VAULT },
      });
      expect(row.profile).toMatchObject({
        profileId: link.profileId,
        organizationId: ORG,
      });
      expect(row.credentials).toHaveLength(1);
      const [credential] = row.credentials;
      expect(credential?.secretHash).toBe(
        credentials.hashCredential(agent.credential),
      );
      expect(credential).toMatchObject({
        organizationId: ORG,
        tokenId: idOf(agent.credential),
        createdVia: "connect",
        createdBy: idOf(token),
        expiresAt: null,
        revokedAt: null,
      });
      expect(JSON.stringify(row)).not.toContain(agent.credential);
      expect(JSON.stringify(row)).not.toContain(secretOf(agent.credential));

      // The token records its use.
      const used = await db.connectToken.findFirstOrThrow({
        where: { tokenId: idOf(token) },
      });
      expect(used.lastUsedAt).not.toBeNull();
      const state: unknown = JSON.parse(
        (await call("GET", `/vaults/${VAULT}/connect-token`)).text,
      );
      expect(state).toMatchObject({ enabled: true });
      expect(state).not.toMatchObject({ lastUsedAt: null });
    });

    it("picks a name from the runtime when none is sent, and each run makes a new agent", async () => {
      const token = await makeConnectToken();
      const first = created(
        await call("POST", "/agents", {}, { bearer: token }),
      );
      const second = created(
        await call("POST", "/agents", { runtime: "docker" }, { bearer: token }),
      );
      expect(first.name).toMatch(/^linux-[0-9a-f]{4}$/);
      expect(second.name).toMatch(/^docker-[0-9a-f]{4}$/);
      expect(second.id).not.toBe(first.id);
      expect(second.credential).not.toBe(first.credential);
      expect(await agentsIn(VAULT)).toBe(3);
    });

    it("names the agent after its host, with 4 hex added when taken, inside 64 characters", async () => {
      const token = await makeConnectToken();
      const first = created(
        await call("POST", "/agents", { host: "build-box" }, { bearer: token }),
      );
      const again = created(
        await call("POST", "/agents", { host: "build-box" }, { bearer: token }),
      );
      expect(first.name).toBe("build-box");
      expect(again.name).toMatch(/^build-box-[0-9a-f]{4}$/);
      // A 64-character host that is taken: the stem is cut so the name
      // stays inside the limit.
      const long = "h".repeat(64);
      created(await call("POST", "/agents", { host: long }, { bearer: token }));
      const clamped = created(
        await call("POST", "/agents", { host: long }, { bearer: token }),
      );
      expect(clamped.name).toMatch(/^h{59}-[0-9a-f]{4}$/);
      expect(clamped.name).toHaveLength(64);
      // A name sent beside it wins.
      const named = created(
        await call(
          "POST",
          "/agents",
          { host: "build-box", name: "ci" },
          { bearer: token },
        ),
      );
      expect(named.name).toBe("ci");
      // A Mac's dashes are its name's spaces, and its .local goes. On any
      // other system a dash is part of the name.
      const mac = created(
        await call(
          "POST",
          "/agents",
          { host: "Janes-MacBook-Pro.local", runtime: "macos" },
          { bearer: token },
        ),
      );
      expect(mac.name).toBe("Janes MacBook Pro");
      const linux = created(
        await call(
          "POST",
          "/agents",
          { host: "ip-10-0-0-12" },
          { bearer: token },
        ),
      );
      expect(linux.name).toBe("ip-10-0-0-12");
    });

    it("refuses a vaultId in the body, even its own vault's", async () => {
      const token = await makeConnectToken();
      for (const vaultId of [VAULT, VAULT2, OTHER_VAULT]) {
        const res = await call(
          "POST",
          "/agents",
          { vaultId },
          { bearer: token },
        );
        expect({ vaultId, status: res.status }).toEqual({
          vaultId,
          status: 422,
        });
        expect(res.text).not.toContain("oc_agent_");
      }
      expect(await agentsIn(VAULT)).toBe(1);
      expect(await agentsIn(VAULT2)).toBe(0);
      expect(await agentsIn(OTHER_VAULT)).toBe(0);
    });

    it("a turned-off, replaced, made-up or wrong-secret token is 401 with one message, and makes nothing", async () => {
      const replaced = await makeConnectToken();
      const live = await makeConnectToken();
      const off = await makeConnectToken(VAULT2);
      expect(
        (await call("DELETE", `/vaults/${VAULT2}/connect-token`)).status,
      ).toBe(204);
      const madeUp = `oc_connect_${"a".repeat(12)}_${"A".repeat(43)}`;
      const wrongSecret = `oc_connect_${idOf(live)}_${"A".repeat(43)}`;

      const answers = new Set<string>();
      for (const bearer of [replaced, off, madeUp, wrongSecret]) {
        const res = await call("POST", "/agents", {}, { bearer });
        expect(res.status).toBe(401);
        const body: unknown = JSON.parse(res.text);
        answers.add(
          JSON.stringify(body, (key, value: unknown) =>
            key === "requestId" ? null : value,
          ),
        );
      }
      // Nothing tells one failure from another.
      expect(answers.size).toBe(1);
      expect(await agentsIn(VAULT)).toBe(1);
      expect(await agentsIn(VAULT2)).toBe(0);
      expect(await db.agentCredential.count()).toBe(
        await db.agentCredential.count({
          where: { organizationId: { notIn: [ORG, OTHER_ORG] } },
        }),
      );
    });

    it("the token check itself refuses a token that is off or replaced", async () => {
      // The create call checks again inside its transaction, and both
      // answer 401. This pins the first check on its own.
      const replaced = await makeConnectToken();
      const off = await makeConnectToken();
      expect(await connectAuth.authenticateConnectToken(replaced)).toBeNull();
      expect(await connectAuth.authenticateConnectToken(off)).not.toBeNull();
      await db.connectToken.updateMany({
        where: { tokenId: idOf(off) },
        data: { revokedAt: new Date() },
      });
      expect(await connectAuth.authenticateConnectToken(off)).toBeNull();
    });

    it("a token turned off after its check makes nothing", async () => {
      const token = await makeConnectToken();
      const principal = await connectAuth.authenticateConnectToken(token);
      if (!principal) throw new Error("the token should check out");
      await db.connectToken.updateMany({
        where: { id: principal.id },
        data: { revokedAt: new Date() },
      });
      const result = await service.connectAgent({
        organizationId: principal.organizationId,
        vaultId: principal.vaultId,
        runtime: "linux",
        creator: { kind: "connect", token: principal },
      });
      expect(result).toEqual({ ok: false, reason: "token_stopped" });
      expect(await agentsIn(VAULT)).toBe(1);
    });

    it("keeps what the agent says it is and what it runs on, as labels", async () => {
      const token = await makeConnectToken();
      const agent = created(
        await call(
          "POST",
          "/agents",
          { name: "labelled", runtime: "macos", kind: "claude" },
          { bearer: token },
        ),
      );
      expect(agent).toMatchObject({ runtime: "macos", kind: "claude" });
      expect(
        await db.agent.findUnique({
          where: { id: agent.id },
          select: { runtime: true, kind: true },
        }),
      ).toEqual({ runtime: "macos", kind: "claude" });

      // No kind sent: not known, as for every agent from before.
      const plain = created(
        await call(
          "POST",
          "/agents",
          { name: "plain" },
          { bearer: await makeConnectToken() },
        ),
      );
      expect(plain).toMatchObject({ runtime: "linux", kind: null });

      // A kind that is not a short lowercase label is refused.
      const refused = await call(
        "POST",
        "/agents",
        { name: "loud", kind: "Claude Code!" },
        { bearer: await makeConnectToken() },
      );
      expect(refused.status).toBe(422);
    });

    it("audits the agent against the token, never a person as the actor, and never the credential", async () => {
      const token = await makeConnectToken();
      const agent = created(
        await call("POST", "/agents", { name: "audited" }, { bearer: token }),
      );
      const rows = await db.auditLog.findMany({
        where: { organizationId: ORG, service: "agent" },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: "create",
        actorKind: "service",
        serviceActor: "connect-token",
        workspaceId: VAULT,
      });
      expect(rows[0]?.metadata).toMatchObject({
        agentId: agent.id,
        name: "audited",
        vaultId: VAULT,
        via: "connect",
        connectTokenId: idOf(token),
        credentialId: idOf(agent.credential),
      });
      const everyAudit = JSON.stringify(
        await db.auditLog.findMany({ where: { organizationId: ORG } }),
      );
      for (const secret of [agent.credential, token]) {
        expect(everyAudit).not.toContain(secret);
        expect(everyAudit).not.toContain(secretOf(secret));
      }
      expect(everyAudit).not.toContain("oc_agent_");
      expect(everyAudit).not.toContain("oc_connect_");
    });

    it("audit names the token's maker, else the earliest owner, else refuses", async () => {
      const token = await makeConnectToken();
      const namedOn = async (agentId: string) =>
        (
          await db.auditLog.findMany({
            where: { organizationId: ORG, service: "agent" },
          })
        ).find((row) => JSON.stringify(row.metadata).includes(agentId))?.userId;

      const first = created(
        await call("POST", "/agents", { name: "by-maker" }, { bearer: token }),
      );
      expect(await namedOn(first.id)).toBe(USER);

      // A second owner joins, then the maker is suspended.
      await db.organizationMember.create({
        data: {
          organizationId: ORG,
          userId: OTHER,
          userEmail: `${OTHER}@example.com`,
          role: "owner",
        },
      });
      await db.organizationMember.updateMany({
        where: { organizationId: ORG, userId: USER },
        data: { status: "suspended" },
      });
      const second = created(
        await call("POST", "/agents", { name: "by-owner" }, { bearer: token }),
      );
      expect(await namedOn(second.id)).toBe(OTHER);

      // No active member at all: nothing is made.
      await db.organizationMember.updateMany({
        where: { organizationId: ORG },
        data: { status: "suspended" },
      });
      const before = await agentsIn(VAULT);
      const refused = await call(
        "POST",
        "/agents",
        { name: "by-no-one" },
        { bearer: token },
      );
      expect(refused.status).toBe(403);
      expect(refused.text).not.toContain("oc_agent_");
      expect(await agentsIn(VAULT)).toBe(before);
    });

    it("no log line carries the credential or the connect token", async () => {
      const token = await makeConnectToken();
      const agent = created(
        await call("POST", "/agents", { name: "logged" }, { bearer: token }),
      );
      // Failures log too: a taken name, and a dead token.
      await call("POST", "/agents", { name: "logged" }, { bearer: token });
      await call(
        "POST",
        "/agents",
        {},
        { bearer: `oc_connect_${idOf(token)}_${"B".repeat(43)}` },
      );
      const { logger } = await import("../logger.js");
      logger.info("probe-line");
      const logged = logLines.join("\n");
      expect(logged).toContain("probe-line");
      expect(logged).not.toContain("oc_agent_");
      expect(logged).not.toContain("oc_connect_");
      expect(logged).not.toContain(secretOf(agent.credential));
      expect(logged).not.toContain(secretOf(token));
    });

    it("another organization's token connects to its own vault only", async () => {
      const mine = await makeConnectToken(VAULT);
      const theirs = await makeConnectToken(OTHER_VAULT, OTHER, OTHER_ORG);
      const agent = created(
        await call("POST", "/agents", { name: "theirs" }, { bearer: theirs }),
      );
      expect(agent.vaultId).toBe(OTHER_VAULT);
      expect(await agentsIn(VAULT)).toBe(1);
      const credential = await db.agentCredential.findFirstOrThrow({
        where: { agentId: agent.id },
      });
      expect(credential.organizationId).toBe(OTHER_ORG);
      // The first organization never sees it.
      const list = await call("GET", "/agents");
      expect(list.text).not.toContain(agent.id);
      expect((await call("GET", `/agents/${agent.id}`)).status).toBe(404);
      expect(mine).not.toBe(theirs);
    });
  });

  describe("with a person's key or session", () => {
    it("a key with manage connects an agent to a vault its person can use", async () => {
      const key = await makeKey("manage", ["manage"]);
      const agent = created(
        await call(
          "POST",
          "/agents",
          { vaultId: VAULT, name: "by-key" },
          { bearer: key.token },
        ),
      );
      expect(agent.vaultId).toBe(VAULT);
      expect(agent.credential).toMatch(CREDENTIAL_SHAPE);
      const credential = await db.agentCredential.findFirstOrThrow({
        where: { agentId: agent.id },
      });
      expect(credential).toMatchObject({
        createdVia: "key",
        createdBy: key.id,
        secretHash: credentials.hashCredential(agent.credential),
      });
      const audit = await db.auditLog.findFirstOrThrow({
        where: { organizationId: ORG, service: "agent" },
      });
      expect(audit).toMatchObject({ userId: USER, actorKind: "user" });
      expect(audit.metadata).toMatchObject({
        agentId: agent.id,
        via: "key",
        viaKeyId: key.id,
      });
      expect(JSON.stringify(audit)).not.toContain(secretOf(agent.credential));
      expect(JSON.stringify(audit)).not.toContain(secretOf(key.token));
    });

    it("a signed-in session connects one too", async () => {
      const agent = created(
        await call("POST", "/agents", { vaultId: VAULT2, name: "by-hand" }),
      );
      expect(agent.vaultId).toBe(VAULT2);
      const credential = await db.agentCredential.findFirstOrThrow({
        where: { agentId: agent.id },
      });
      expect(credential).toMatchObject({
        createdVia: "session",
        createdBy: USER,
      });
    });

    it("needs a vaultId, and a key needs manage", async () => {
      const manage = await makeKey("manage", ["manage"]);
      const approve = await makeKey("approve", ["approve"]);
      const noVault = await call(
        "POST",
        "/agents",
        { name: "x" },
        { bearer: manage.token },
      );
      expect(noVault.status).toBe(422);
      const forbidden = await call(
        "POST",
        "/agents",
        { vaultId: VAULT },
        { bearer: approve.token },
      );
      expect(forbidden.status).toBe(403);
      expect(await agentsIn(VAULT)).toBe(1);
    });

    it("another organization's vault, and one the person cannot use, answer 404 and make nothing", async () => {
      const key = await makeKey("manage", ["manage"]);
      // A planted agent and credential in the second organization.
      const planted = credentials.makeCredential("agent");
      await db.agent.create({
        data: {
          id: OTHER_AGENT,
          workspaceId: OTHER_VAULT,
          name: "planted",
          identifier: "planted",
          credentials: {
            create: {
              organizationId: OTHER_ORG,
              tokenId: planted.tokenId,
              secretHash: planted.secretHash,
              createdVia: "session",
              createdBy: OTHER,
            },
          },
        },
      });
      for (const options of [{ bearer: key.token }, {}]) {
        const res = await call(
          "POST",
          "/agents",
          { vaultId: OTHER_VAULT, name: "planted" },
          options,
        );
        expect(res.status).toBe(404);
        expect(res.text).not.toContain(planted.tokenId);
      }
      denied.add(VAULT2);
      const cannot = await call("POST", "/agents", { vaultId: VAULT2 });
      expect(cannot.status).toBe(404);
      expect(await agentsIn(OTHER_VAULT)).toBe(1);
      expect(await agentsIn(VAULT2)).toBe(0);
      // The planted agent is invisible to the first organization.
      expect((await call("GET", "/agents")).text).not.toContain(OTHER_AGENT);
      expect((await call("GET", `/agents/${OTHER_AGENT}`)).status).toBe(404);
    });
  });

  describe("the name rule", () => {
    it("a name a live agent holds is 409, in that vault only", async () => {
      created(await call("POST", "/agents", { vaultId: VAULT, name: "dup" }));
      const again = await call("POST", "/agents", {
        vaultId: VAULT,
        name: "dup",
      });
      expect(again.status).toBe(409);
      expect(again.text).not.toContain("oc_agent_");
      // An agent from before 3.0 no longer holds its name: its old token
      // does not work, so connecting it again under that name is fine.
      created(
        await call("POST", "/agents", { vaultId: VAULT, name: "old-timer" }),
      );
      // Another vault is another list.
      created(await call("POST", "/agents", { vaultId: VAULT2, name: "dup" }));
      expect(await agentsIn(VAULT)).toBe(3);
    });

    it("two creates of one name at once: one wins", async () => {
      const results = await Promise.all(
        [1, 2, 3, 4].map(() =>
          call("POST", "/agents", { vaultId: VAULT, name: "race" }),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
      expect(
        await db.agent.count({ where: { workspaceId: VAULT, name: "race" } }),
      ).toBe(1);
      // No loser left anything behind: one new agent in the vault beside
      // the old one, one credential, one audit row that says one was made.
      expect(await agentsIn(VAULT)).toBe(2);
      expect(
        await db.agentCredential.count({ where: { organizationId: ORG } }),
      ).toBe(1);
      expect(
        await db.agentProfile.count({ where: { organizationId: ORG } }),
      ).toBe(1);
      const made = await db.auditLog.findMany({
        where: { organizationId: ORG, service: "agent", action: "create" },
      });
      expect(made).toHaveLength(1);
      for (const loser of results.filter((r) => r.status === 409)) {
        expect(loser.text).not.toContain("oc_agent_");
      }
    });

    it("an expired agent and a disconnected one free their names", async () => {
      const expiring = created(
        await call("POST", "/agents", { vaultId: VAULT, name: "temp" }),
      );
      const stopped = created(
        await call("POST", "/agents", { vaultId: VAULT, name: "gone" }),
      );
      await db.agentCredential.updateMany({
        where: { agentId: expiring.id },
        data: { expiresAt: new Date(Date.now() - MINUTE) },
      });
      await db.agentCredential.updateMany({
        where: { agentId: stopped.id },
        data: { revokedAt: new Date() },
      });
      const temp = created(
        await call("POST", "/agents", { vaultId: VAULT, name: "temp" }),
      );
      const gone = created(
        await call("POST", "/agents", { vaultId: VAULT, name: "gone" }),
      );
      expect(temp.id).not.toBe(expiring.id);
      expect(gone.id).not.toBe(stopped.id);
    });

    it("an expired credential that was never revoked is replaced by a new agent, and two at once give one winner", async () => {
      const old = created(
        await call("POST", "/agents", { vaultId: VAULT, name: "nightly" }),
      );
      await db.agentCredential.updateMany({
        where: { agentId: old.id },
        data: { expiresAt: new Date(Date.now() - MINUTE) },
      });

      // Two people take the freed name at the same moment.
      const results = await Promise.all(
        [0, 1].map(() =>
          call("POST", "/agents", { vaultId: VAULT, name: "nightly" }),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      const winner = results.find((r) => r.status === 201);
      if (!winner) throw new Error("no winner");
      const fresh = created(winner);
      expect(fresh.id).not.toBe(old.id);
      expect(fresh.credential).not.toBe(old.credential);

      // The old agent keeps its row and its credential, expired and not
      // revoked. The new one holds the only credential that still works.
      const rows = await db.agentCredential.findMany({
        where: { agentId: { in: [old.id, fresh.id] } },
      });
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.revokedAt === null)).toBe(true);
      const now = Date.now();
      const working = rows.filter(
        (row) => row.expiresAt === null || row.expiresAt.getTime() > now,
      );
      expect(working.map((row) => row.agentId)).toEqual([fresh.id]);
      expect(working[0]?.tokenId).toBe(idOf(fresh.credential));
    });

    it("refuses an empty or over-long name, and an unknown field or runtime", async () => {
      for (const body of [
        { vaultId: VAULT, name: "   " },
        { vaultId: VAULT, name: "n".repeat(65) },
        { vaultId: VAULT, name: "line\nbreak" },
        { vaultId: VAULT, runtime: "solaris" },
        { vaultId: VAULT, accessToken: "aoc_x" },
      ]) {
        const res = await call("POST", "/agents", body);
        expect({ body, status: res.status }).toEqual({ body, status: 422 });
      }
      expect(await agentsIn(VAULT)).toBe(1);
    });
  });

  describe("expiry", () => {
    it("takes a time 5 minutes to 90 days ahead, and refuses the rest", async () => {
      const at = (ms: number) => new Date(Date.now() + ms).toISOString();
      for (const expiresAt of [
        at(4 * MINUTE),
        at(-MINUTE),
        at(91 * DAY),
        "tomorrow",
        "2026-12-01",
      ]) {
        const res = await call("POST", "/agents", {
          vaultId: VAULT,
          expiresAt,
        });
        expect({ expiresAt, status: res.status }).toEqual({
          expiresAt,
          status: 422,
        });
      }
      expect(await agentsIn(VAULT)).toBe(1);

      const soon = at(6 * MINUTE);
      const far = at(89 * DAY);
      const a = created(
        await call("POST", "/agents", { vaultId: VAULT, expiresAt: soon }),
      );
      const b = created(
        await call("POST", "/agents", { vaultId: VAULT, expiresAt: far }),
      );
      expect(a.expiresAt).toBe(soon);
      expect(b.expiresAt).toBe(far);
      const row = await db.agentCredential.findFirstOrThrow({
        where: { agentId: a.id },
      });
      expect(row.expiresAt?.toISOString()).toBe(soon);
    });

    it("an expired agent stays listed, marked expired", async () => {
      const agent = created(
        await call("POST", "/agents", {
          vaultId: VAULT,
          name: "sandbox",
          expiresAt: new Date(Date.now() + 10 * MINUTE).toISOString(),
        }),
      );
      const read = async (): Promise<unknown> =>
        JSON.parse((await call("GET", `/agents/${agent.id}`)).text);
      expect(await read()).toMatchObject({
        status: "active",
        expiresAt: agent.expiresAt,
        runtime: "linux",
      });
      const past = new Date(Date.now() - MINUTE);
      await db.agentCredential.updateMany({
        where: { agentId: agent.id },
        data: { expiresAt: past },
      });
      expect(await read()).toMatchObject({
        status: "expired",
        expiresAt: past.toISOString(),
      });
      const list = await call("GET", `/agents?vault=${VAULT}`);
      expect(list.text).toContain(agent.id);
      // An agent from before 3.0 has no credential row: active, no expiry.
      expect(
        JSON.parse((await call("GET", `/agents/${OLD_AGENT}`)).text),
      ).toMatchObject({ status: "active", expiresAt: null, runtime: null });
    });
  });

  describe("what each credential can reach", () => {
    it("no read returns the credential, its hash or its id", async () => {
      const agent = created(
        await call("POST", "/agents", { vaultId: VAULT, name: "read-me" }),
      );
      const row = await db.agentCredential.findFirstOrThrow({
        where: { agentId: agent.id },
      });
      for (const path of [
        "/agents",
        `/agents/${agent.id}`,
        `/agents?vault=${VAULT}`,
        `/vaults/${VAULT}`,
        `/v1/agents/${agent.id}`,
      ]) {
        const res = await call("GET", path, undefined, {
          headers: { "x-workspace-id": VAULT },
        });
        expect({ path, status: res.status }).toEqual({ path, status: 200 });
        expect(res.text).not.toContain("oc_agent_");
        expect(res.text).not.toContain(secretOf(agent.credential));
        expect(res.text).not.toContain(row.secretHash);
        expect(res.text).not.toContain(row.tokenId);
      }
    });

    it("person routes and connect refuse an agent credential (403 person_required)", async () => {
      const agent = created(
        await call("POST", "/agents", { vaultId: VAULT, name: "narrow" }),
      );
      const before = await agentsIn(VAULT);
      // The 403 looks the credential up, nothing more: the agent and its
      // credential rows are the same after as before, field for field.
      const rowsOf = async () => ({
        agent: await db.agent.findUniqueOrThrow({ where: { id: agent.id } }),
        credentials: await db.agentCredential.findMany({
          where: { agentId: agent.id },
          orderBy: { tokenId: "asc" },
        }),
      });
      const rowsBefore = await rowsOf();
      const routes: [string, string, unknown][] = [
        ["POST", "/agents", {}],
        ["POST", "/agents", { vaultId: VAULT }],
        ["GET", "/agents", undefined],
        ["GET", `/agents/${agent.id}`, undefined],
        ["GET", "/vaults", undefined],
        ["POST", `/vaults/${VAULT}/connect-token`, undefined],
        ["GET", "/keys", undefined],
        ["GET", "/me", undefined],
        ["GET", "/v1/agents", undefined],
        ["GET", "/v1/user", undefined],
      ];
      for (const [method, path, body] of routes) {
        const res = await call(method, path, body, {
          bearer: agent.credential,
          headers: { "x-workspace-id": VAULT },
        });
        expect({ method, path, status: res.status }).toEqual({
          method,
          path,
          status: 403,
        });
        // The answer names nothing of the agent, its vault or organization.
        expect(res.text).toContain("person_required");
        expect(res.text).toContain("This call is for a person, not an agent.");
        for (const named of [
          agent.id,
          agent.name,
          VAULT,
          ORG,
          idOf(agent.credential),
          secretOf(agent.credential),
        ]) {
          expect({ path, named, has: res.text.includes(named) }).toEqual({
            path,
            named,
            has: false,
          });
        }
      }
      expect(await agentsIn(VAULT)).toBe(before);
      expect(await rowsOf()).toEqual(rowsBefore);
    });

    it("on /v1, by path: an auth() route gives 403 person_required, a session-only route stays 401", async () => {
      const agent = created(
        await call("POST", "/agents", { vaultId: VAULT, name: "v1-split" }),
      );
      const asAgent = (method: string, path: string) =>
        call(method, path, undefined, {
          bearer: agent.credential,
          headers: { "x-workspace-id": VAULT },
        });
      // auth(): the organization's routes.
      const scoped = await asAgent("GET", "/v1/agents");
      expect(scoped.status).toBe(403);
      expect(errorField(scoped.text, "code")).toBe("person_required");
      // sessionAuth(): the person's own account. Every key is 401 there.
      const sessionOnly = await asAgent("GET", "/v1/user/deletion-impact");
      expect(sessionOnly.status).toBe(401);
      expect(sessionOnly.text).not.toContain("person_required");
    });

    it("the 403 takes the same failure path as the 401: no caller, counted the same, no audit row", async () => {
      const audit = await import("../../middleware/failure-audit.js");
      const agent = created(
        await call("POST", "/agents", { vaultId: VAULT, name: "counted" }),
      );
      const unknown = credentials.makeCredential("agent").token;
      const rowsBefore = await db.auditLog.count({
        where: { organizationId: ORG, status: "failure" },
      });
      const countFor = async (bearer: string, status: number) => {
        audit.resetFailureAudit();
        for (let i = 0; i < 3; i++) {
          const res = await call("GET", `/agents/${agent.id}`, undefined, {
            bearer,
            headers: { "x-workspace-id": VAULT },
          });
          expect(res.status).toBe(status);
        }
        return audit.unidentifiedFailureCount();
      };
      expect(await countFor(agent.credential, 403)).toBe(
        await countFor(unknown, 401),
      );
      expect(audit.unidentifiedFailureCount()).toBe(3);
      expect(
        await db.auditLog.count({
          where: { organizationId: ORG, status: "failure" },
        }),
      ).toBe(rowsBefore);
    });

    it("an agent's credential that does not check out stays 401 on a person route", async () => {
      const agent = created(
        await call("POST", "/agents", { vaultId: VAULT, name: "gone" }),
      );
      const unknown = credentials.makeCredential("agent").token;
      const wrongSecret = `oc_agent_${idOf(agent.credential)}_${"A".repeat(43)}`;
      for (const bearer of [unknown, wrongSecret, "oc_agent_"]) {
        for (const path of ["/agents", "/me", "/v1/user"]) {
          const res = await call("GET", path, undefined, {
            bearer,
            headers: { "x-workspace-id": VAULT },
          });
          expect({ bearer, path, status: res.status }).toEqual({
            bearer,
            path,
            status: 401,
          });
          expect(res.text).not.toContain("person_required");
        }
      }
      // Revoked: the same credential that was 403 a moment ago is 401.
      expect(
        (
          await call("GET", "/agents", undefined, {
            bearer: agent.credential,
            headers: { "x-workspace-id": VAULT },
          })
        ).status,
      ).toBe(403);
      await db.agentCredential.updateMany({
        where: { agentId: agent.id },
        data: { revokedAt: new Date() },
      });
      for (const path of ["/agents", "/me", "/v1/user"]) {
        const res = await call("GET", path, undefined, {
          bearer: agent.credential,
          headers: { "x-workspace-id": VAULT },
        });
        expect({ path, status: res.status }).toEqual({ path, status: 401 });
      }
    });

    it("a connect token reaches the connect call and nothing else", async () => {
      const token = await makeConnectToken();
      for (const [method, path] of [
        ["GET", "/agents"],
        ["GET", `/agents/${OLD_AGENT}`],
        ["GET", "/vaults"],
        ["GET", "/keys"],
        ["GET", "/me"],
        ["GET", "/v1/agents"],
      ] as const) {
        const res = await call(method, path, undefined, {
          bearer: token,
          headers: { "x-workspace-id": VAULT },
        });
        expect({ method, path, status: res.status }).toEqual({
          method,
          path,
          status: 401,
        });
      }
      created(await call("POST", "/agents", {}, { bearer: token }));
    });

    it("an empty, missing or null-looking bearer never resolves to an agent", async () => {
      created(
        await call("POST", "/agents", { vaultId: VAULT, name: "tokenless" }),
      );
      const before = await agentsIn(VAULT);
      for (const authorization of [
        null,
        "",
        "Bearer",
        "Bearer ",
        "Bearer null",
        "Bearer undefined",
        "Bearer aoc_",
        "Bearer oc_agent_",
        "Basic Og==",
      ]) {
        for (const [method, path, body] of [
          ["POST", "/agents", { vaultId: VAULT }],
          ["GET", "/agents", undefined],
          ["GET", "/v1/agents", undefined],
        ] as const) {
          const res = await call(method, path, body, {
            authorization,
            headers: { "x-workspace-id": VAULT },
          });
          expect({ authorization, path, status: res.status }).toEqual({
            authorization,
            path,
            status: 401,
          });
        }
      }
      expect(await agentsIn(VAULT)).toBe(before);
    });

    it("one organization cannot make, read, replace or stop a credential of another's agent", async () => {
      // An agent of the second organization, made the real way.
      const theirs = created(
        await call(
          "POST",
          "/agents",
          { vaultId: OTHER_VAULT, name: "theirs" },
          { user: OTHER, org: OTHER_ORG },
        ),
      );
      const before = await db.agentCredential.findFirstOrThrow({
        where: { agentId: theirs.id },
      });
      const key = await makeKey("manage", ["manage"]);

      for (const options of [{}, { bearer: key.token }]) {
        // Make: a second credential holder in their vault, or their name.
        expect(
          (
            await call(
              "POST",
              "/agents",
              { vaultId: OTHER_VAULT, name: "theirs" },
              options,
            )
          ).status,
        ).toBe(404);
        // Read.
        const read = await call(
          "GET",
          `/agents/${theirs.id}`,
          undefined,
          options,
        );
        expect(read.status).toBe(404);
        expect(
          (await call("GET", "/agents", undefined, options)).text,
        ).not.toContain(theirs.id);
        // Stop: the only call that could is the old one. The old replace
        // call is removed, and is asked here all the same.
        // Asked through the caller's own vault, and through theirs.
        for (const vault of [VAULT, OTHER_VAULT]) {
          const headers = { "x-workspace-id": vault };
          for (const [method, path] of [
            ["POST", `/v1/agents/${theirs.id}/regenerate-token`],
            ["DELETE", `/v1/agents/${theirs.id}`],
            ["GET", `/v1/agents/${theirs.id}`],
          ] as const) {
            const res = await call(method, path, undefined, {
              ...options,
              headers,
            });
            // Through the caller's own vault the agent is not found. Naming
            // the other organization's vault is refused at sign-in, before
            // any agent is looked up: the old calls answer 401 there.
            expect(res.status, `${method} ${path} as ${vault}`).toBe(
              vault === VAULT ? 404 : 401,
            );
            expect(res.text).not.toContain("aoc_");
            expect(res.text).not.toContain(before.tokenId);
          }
        }
      }

      // Nothing of theirs moved.
      expect(
        await db.agentCredential.findMany({ where: { agentId: theirs.id } }),
      ).toEqual([before]);
      expect(
        await db.agent.findUniqueOrThrow({
          where: { id: theirs.id },
          select: { workspaceId: true },
        }),
      ).toEqual({ workspaceId: OTHER_VAULT });
    });

    it("the vault rule refuses another organization's vault by itself", async () => {
      // The create call has two fences for this: the person's own check,
      // and the vault rule, whose query carries the caller's organization.
      // With the first one gone the second still answers 404, so this
      // asks the second directly, with nothing in front of it.
      const rule = await import("../../services/vault-agent-rule.js");
      await expect(
        rule.requireAgentVault(ORG, OTHER_VAULT),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        rule.requireAgentVault(OTHER_ORG, VAULT),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await rule.requireAgentVault(ORG, VAULT)).toMatchObject({
        vaultId: VAULT,
        organizationId: ORG,
      });
      // And through the service, as a person of the first organization
      // whose own check was skipped: nothing is made in the other vault.
      await expect(
        service.connectAgent({
          organizationId: ORG,
          vaultId: OTHER_VAULT,
          runtime: "linux",
          creator: {
            kind: "session",
            userId: USER,
            userEmail: `${USER}@example.com`,
          },
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await agentsIn(OTHER_VAULT)).toBe(0);
    });

    it("refuses Idempotency-Key, so the answer is never stored", async () => {
      const token = await makeConnectToken();
      for (const options of [{ bearer: token }, {}]) {
        const res = await call(
          "POST",
          "/agents",
          { vaultId: options.bearer ? undefined : VAULT },
          { ...options, headers: { "idempotency-key": "retry-1" } },
        );
        expect(res.status).toBe(400);
        expect(res.text).not.toContain("oc_agent_");
      }
      expect(await agentsIn(VAULT)).toBe(1);
      expect(
        await db.idempotencyKey.count({ where: { organizationId: ORG } }),
      ).toBe(0);
    });
  });

  describe("the removed /v1 agent calls", () => {
    it("GET and POST /v1/agents answer 410 with the way forward, and make nothing", async () => {
      const before = await agentsIn(VAULT);
      for (const [method, body] of [
        ["GET", undefined],
        ["POST", { name: "old-way", identifier: "old-way" }],
      ] as const) {
        const res = await call(method, "/v1/agents", body, {
          headers: { "x-workspace-id": VAULT },
        });
        expect({ method, status: res.status }).toEqual({ method, status: 410 });
        expect(res.text).toContain("/v2/agents");
        expect(res.text).not.toContain("aoc_");
        expect(res.text).not.toContain(OLD_AGENT);
      }
      expect(await agentsIn(VAULT)).toBe(before);
    });

    it("GET /v1/container-config answers 410 for every caller, and names no agent", async () => {
      for (const [path, headers] of [
        ["/v1/container-config", { "x-workspace-id": VAULT }],
        ["/v1/container-config?agent=old-timer", { "x-workspace-id": VAULT }],
        ["/v1/container-config", {}],
      ] as const) {
        const res = await call("GET", path, undefined, { headers });
        expect({ path, status: res.status }).toEqual({ path, status: 410 });
        expect(res.text).toContain("/v2/agents/me");
        expect(res.text).not.toContain(OLD_AGENT);
      }
      const anonymous = await call("GET", "/v1/container-config", undefined, {
        authorization: null,
      });
      expect(anonymous.status).toBe(410);
    });

    it("the removed regenerate call answers 404, old agent or new", async () => {
      const agent = created(
        await call("POST", "/agents", { vaultId: VAULT, name: "no-old" }),
      );
      const headers = { "x-workspace-id": VAULT };
      for (const id of [agent.id, OLD_AGENT]) {
        const res = await call(
          "POST",
          `/v1/agents/${id}/regenerate-token`,
          undefined,
          { headers },
        );
        expect(res.status).toBe(404);
        expect(JSON.parse(res.text)).toEqual({
          error: {
            message: expect.stringContaining("Unrecognized request URL"),
            type: "invalid_request_error",
          },
        });
        expect(res.text).not.toContain("aoc_");
      }
    });
  });

  describe("the rows", () => {
    it("a vault with no access record takes no agents: 409, nothing made", async () => {
      await db.workspace.create({
        data: { id: BARE_VAULT, name: BARE_VAULT, organizationId: ORG },
      });
      const res = await call("POST", "/agents", { vaultId: BARE_VAULT });
      expect(res.status).toBe(409);
      expect(await agentsIn(BARE_VAULT)).toBe(0);
      expect(
        await db.auditLog.count({
          where: { organizationId: ORG, service: "agent" },
        }),
      ).toBe(0);
    });

    it("the build's limit on agents refuses both ways, and nothing is made", async () => {
      const token = await makeConnectToken();
      limit.reached = true;
      for (const res of [
        await call("POST", "/agents", {}, { bearer: token }),
        await call("POST", "/agents", { vaultId: VAULT }),
      ]) {
        expect(res.status).toBe(403);
        expect(res.text).not.toContain("oc_agent_");
      }
      expect(await agentsIn(VAULT)).toBe(1);
    });

    it("answers 503 and makes nothing when the server cannot hash", async () => {
      pepper.on = false;
      const res = await call("POST", "/agents", { vaultId: VAULT });
      expect(res.status).toBe(503);
      expect(await agentsIn(VAULT)).toBe(1);
    });

    it("the database keeps one credential per agent that is not revoked, also past its expiry", async () => {
      const agent = created(
        await call("POST", "/agents", { vaultId: VAULT, name: "one" }),
      );
      const add = () => {
        const next = credentials.makeCredential("agent");
        return db.agentCredential.create({
          data: {
            organizationId: ORG,
            agentId: agent.id,
            tokenId: next.tokenId,
            secretHash: next.secretHash,
            createdVia: "session",
            createdBy: USER,
          },
        });
      };
      const refusedByTheIndex = { code: "P2002" };
      // A second row while the first is live.
      await expect(add()).rejects.toMatchObject(refusedByTheIndex);
      // The first is past its expiry and not revoked: still refused. The
      // index reads revoked_at only, so a later call that replaces a
      // credential must revoke the old row in the same transaction.
      await db.agentCredential.updateMany({
        where: { agentId: agent.id },
        data: { expiresAt: new Date(Date.now() - DAY) },
      });
      await expect(add()).rejects.toMatchObject(refusedByTheIndex);
      expect(
        await db.agentCredential.count({ where: { agentId: agent.id } }),
      ).toBe(1);
      // Revoked: the next one is allowed, and only one.
      await db.agentCredential.updateMany({
        where: { agentId: agent.id },
        data: { revokedAt: new Date() },
      });
      await add();
      await expect(add()).rejects.toMatchObject(refusedByTheIndex);
      expect(
        await db.agentCredential.count({
          where: { agentId: agent.id, revokedAt: null },
        }),
      ).toBe(1);
      // They go with the agent.
      await db.agent.delete({ where: { id: agent.id } });
      expect(
        await db.agentCredential.count({ where: { agentId: agent.id } }),
      ).toBe(0);
    });

    describe("a suspended member is never named on a connect token's audit row", () => {
      const suspend = (userId?: string) =>
        db.organizationMember.updateMany({
          where: { organizationId: ORG, ...(userId ? { userId } : {}) },
          data: { status: "suspended" },
        });
      const principalOf = async () => {
        const principal = await connectAuth.authenticateConnectToken(
          await makeConnectToken(),
        );
        if (!principal) throw new Error("the token should check out");
        return principal;
      };

      it("the create's own lookup skips them, alone", async () => {
        const principal = await principalOf();
        expect(principal.createdByUserId).toBe(USER);
        await db.organizationMember.create({
          data: {
            organizationId: ORG,
            userId: OTHER,
            userEmail: `${OTHER}@example.com`,
            role: "owner",
          },
        });
        await suspend(USER);
        // No audit row is written here: the lookup alone decides.
        expect(await service.auditMemberFor(db, principal)).toEqual({
          userId: OTHER,
          userEmail: `${OTHER}@example.com`,
        });
        await suspend();
        await expect(
          service.auditMemberFor(db, principal),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      });

      it("the audit writer refuses them, alone", async () => {
        const audit = await import("../../services/audit-service.js");
        const row = {
          organizationId: ORG,
          workspaceId: VAULT,
          userId: USER,
          userEmail: `${USER}@example.com`,
          action: audit.AUDIT_ACTIONS.CREATE,
          service: audit.AUDIT_SERVICES.AGENT,
          status: "success" as const,
          metadata: { agentId: "direct" },
        };
        // Named directly, with no lookup in front of it.
        await audit.writeServiceAuditRowOrThrow(db, row, "connect-token");
        await suspend(USER);
        await expect(
          audit.writeServiceAuditRowOrThrow(db, row, "connect-token"),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(
          await db.auditLog.count({
            where: { organizationId: ORG, service: "agent" },
          }),
        ).toBe(1);
      });
    });
  });
});
