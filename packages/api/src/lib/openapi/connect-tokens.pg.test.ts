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
import { seedOldKey } from "../../testing/old-key.js";

/**
 * `/v2/vaults/{id}/connect-token` on REAL PostgreSQL, through the real HTTP
 * stack (auth middleware, the partial unique index, audit):
 *
 *   - the token is shown once: the row holds only its hash, and no read,
 *     audit row or log line ever carries it;
 *   - one live token per vault, also under two rotations at once;
 *   - another organization's vault, and a vault the caller cannot use,
 *     answer 404 and change nothing;
 *   - a connect token is never a person's credential: every person route
 *     refuses it, its own three routes included.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();
const P = "ctokproof-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const USER = `${P}user`;
const OTHER = `${P}other`;
const VAULT = `${P}v`;
const VAULT2 = `${P}v2`;
const BARE_VAULT = `${P}bare`;
const OTHER_VAULT = `${P}ov`;
const TOKEN_SHAPE = /^oc_connect_[a-z2-7]{12}_[0-9A-Za-z]{43}$/;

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

// Turns the server's pepper off for one test: the real check, ANDed with
// this switch.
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
let logger: typeof import("../logger.js").logger;

/** Vaults the stand-in checker says the member cannot use. */
const denied = new Set<string>();

const call = async (
  method: string,
  path: string,
  options: {
    user?: string;
    org?: string;
    bearer?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
) => {
  const res = await app.request(`/v2${path}`, {
    method,
    headers: {
      authorization: options.bearer
        ? `Bearer ${options.bearer}`
        : `Bearer s-${options.user ?? USER}`,
      ...(options.bearer ? {} : { "x-organization-id": options.org ?? ORG }),
      ...options.headers,
      ...(options.body === undefined
        ? {}
        : { "content-type": "application/json" }),
    },
    ...(options.body === undefined
      ? {}
      : { body: JSON.stringify(options.body) }),
  });
  const text = await res.text();
  return { status: res.status, text };
};

const tokenPath = (vault: string) => `/vaults/${vault}/connect-token`;

const make = async (vault = VAULT) => {
  const res = await call("POST", tokenPath(vault));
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

const liveCount = (vault: string) =>
  db.connectToken.count({ where: { vaultId: vault, revokedAt: null } });

describe.skipIf(!PROOF_URL)("/v2 connect tokens (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    // Signs list cursors. Built here: no key-shaped literal in the file.
    process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
    // Hermetic: the gateway flush is an outbound call.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200 })),
    );
    ({ db } = await import("@onecli/db"));
    credentials = await import("../credentials.js");
    ({ logger } = await import("../logger.js"));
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
            canUseVault: async (userId, vault) =>
              !denied.has(vault.id) &&
              (await memberOf(userId, vault.organizationId)),
            usableVaultsWhere: (_userId, organizationId, role) =>
              role === null
                ? { id: { in: [] } }
                : { organizationId, id: { notIn: [...denied] } },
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
    await db.idempotencyKey.deleteMany({ where: { organizationId: orgs } });
    await db.managingKey.deleteMany({ where: { organizationId: orgs } });
    await db.agent.deleteMany({
      where: { workspace: { organizationId: orgs } },
    });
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
  });

  afterAll(async () => {
    if (db) await clean();
    vi.unstubAllGlobals();
    await db?.$disconnect();
  });

  const oneUsePath = (vault = VAULT) => `/vaults/${vault}/connect-tokens`;

  const makeOneUse = async (
    body: { name?: string; provider?: string; expiresInMinutes?: number } = {},
    bearer?: string,
  ) => {
    const res = await call("POST", oneUsePath(), { body, bearer });
    expect(res.status, res.text).toBe(201);
    const { createdOneUseConnectTokenSchema } =
      await import("./connect-tokens");
    return createdOneUseConnectTokenSchema.parse(JSON.parse(res.text));
  };

  const connect = (token: string, body: Record<string, unknown> = {}) =>
    call("POST", "/agents", { bearer: token, body });

  it("makes a one-use token, spends it on exactly one agent, and fixes the name and provider", async () => {
    const token = await makeOneUse({
      name: "manager's agent",
      provider: "boat",
    });
    expect(token.connectToken).toMatch(TOKEN_SHAPE);
    expect(new Date(token.expiresAt).getTime() - Date.now()).toBeGreaterThan(
      14 * 60_000,
    );
    const made = await connect(token.connectToken, {
      name: "ignored",
      provider: "also-ignored",
    });
    expect(made.status, made.text).toBe(201);
    const { createdAgentSchema, agentSchema } = await import("./agents");
    const agent = createdAgentSchema.parse(JSON.parse(made.text));
    expect(agent).toMatchObject({
      name: "manager's agent",
      provider: "boat",
      vaultId: VAULT,
    });
    const self = await call("GET", "/agents/me", { bearer: agent.credential });
    expect(self.status, self.text).toBe(200);
    expect(JSON.parse(self.text).provider).toBe("boat");
    expect((await connect(token.connectToken)).status).toBe(401);
    expect(await db.agent.count({ where: { workspaceId: VAULT } })).toBe(1);
    const row = await db.connectToken.findFirstOrThrow({
      where: { id: token.id, organizationId: ORG },
    });
    expect(row.usedAt).not.toBeNull();
    expect(row.secretHash).toBe(credentials.hashCredential(token.connectToken));
    const read = await call("GET", `/agents/${agent.id}`);
    expect(read.status).toBe(200);
    expect(agentSchema.parse(JSON.parse(read.text))).toMatchObject({
      provider: "boat",
      createdBy: {
        via: "connect",
        person: `${USER}@example.com`,
        keyName: null,
        yourKey: null,
      },
    });
    const audits = JSON.stringify(
      await db.auditLog.findMany({ where: { organizationId: ORG } }),
    );
    expect(audits).not.toContain(token.connectToken);
    expect(audits).not.toContain(token.connectToken.split("_")[3]);
    expect(audits).toContain('"singleUse":true');
    expect(logLines.join("\n")).not.toContain(token.connectToken);
  });

  it("two calls with one one-use token make exactly one agent", async () => {
    const token = await makeOneUse();
    const pair = await Promise.all([
      connect(token.connectToken),
      connect(token.connectToken),
    ]);
    expect(pair.map((p) => p.status).sort()).toEqual([201, 401]);
    expect(await db.agent.count({ where: { workspaceId: VAULT } })).toBe(1);
    expect(
      await db.agentCredential.count({ where: { organizationId: ORG } }),
    ).toBe(1);
    expect(
      await db.auditLog.count({
        where: { organizationId: ORG, service: "agent", action: "create" },
      }),
    ).toBe(1);
  });

  it("unknown, wrong, revoked, expired and used are the same 401 with the same words", async () => {
    const used = await makeOneUse();
    expect((await connect(used.connectToken)).status).toBe(201);
    const expired = await makeOneUse();
    await db.connectToken.update({
      where: { id: expired.id },
      data: { expiresAt: new Date(0) },
    });
    const revoked = await makeOneUse();
    expect((await call("DELETE", `${oneUsePath()}/${revoked.id}`)).status).toBe(
      204,
    );
    const unknown = credentials.makeCredential("connect").token;
    const wrong = `${used.connectToken.slice(0, -1)}${used.connectToken.endsWith("a") ? "b" : "a"}`;
    const answers = await Promise.all(
      [
        unknown,
        wrong,
        used.connectToken,
        expired.connectToken,
        revoked.connectToken,
      ].map((t) => connect(t)),
    );
    for (const answer of answers) {
      expect(answer.status).toBe(401);
      expect(JSON.parse(answer.text).error).toMatchObject({
        code: "unauthenticated",
        message: "Invalid API key or token.",
      });
    }
  });

  it("one-use routes answer 404 for a foreign or unusable vault and never change it", async () => {
    for (const vault of [OTHER_VAULT, VAULT2]) {
      denied.add(VAULT2);
      expect((await call("POST", oneUsePath(vault), { body: {} })).status).toBe(
        404,
      );
      expect((await call("GET", oneUsePath(vault))).status).toBe(404);
      expect(
        (await call("DELETE", `${oneUsePath(vault)}/no-token`)).status,
      ).toBe(404);
    }
    expect(
      await db.connectToken.count({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      }),
    ).toBe(0);
  });

  it("standing rotation and turn-off leave one-use tokens alone, and the reverse", async () => {
    const standing = await make();
    const one = await makeOneUse();
    const next = await make();
    expect((await connect(standing)).status).toBe(401);
    expect((await call("DELETE", `${oneUsePath()}/${one.id}`)).status).toBe(
      204,
    );
    expect((await connect(next)).status).toBe(201);
    const still = await makeOneUse();
    expect((await call("DELETE", tokenPath(VAULT))).status).toBe(204);
    expect((await connect(still.connectToken)).status).toBe(201);
    expect((await call("DELETE", `${oneUsePath()}/${still.id}`)).status).toBe(
      404,
    );
    const standingRow = await db.connectToken.findFirstOrThrow({
      where: {
        organizationId: ORG,
        singleUse: false,
        tokenId: next.split("_")[2],
      },
    });
    expect(
      (await call("DELETE", `${oneUsePath()}/${standingRow.id}`)).status,
    ).toBe(404);
  });

  it("lists only live one-use tokens in pages and never returns the token", async () => {
    await make();
    const expired = await makeOneUse();
    await db.connectToken.update({
      where: { id: expired.id },
      data: { expiresAt: new Date(0) },
    });
    const used = await makeOneUse();
    await connect(used.connectToken);
    const off = await makeOneUse();
    await call("DELETE", `${oneUsePath()}/${off.id}`);
    const a = await makeOneUse({ name: "a" });
    const b = await makeOneUse({ name: "b" });
    const first = await call("GET", `${oneUsePath()}?limit=1`);
    expect(first.status, first.text).toBe(200);
    expect(
      JSON.parse(first.text).data.map((r: { id: string }) => r.id),
    ).toEqual([b.id]);
    const cursor: unknown = JSON.parse(first.text).nextCursor;
    if (typeof cursor !== "string") throw new Error("no next cursor");
    const second = await call(
      "GET",
      `${oneUsePath()}?limit=1&cursor=${encodeURIComponent(cursor)}`,
    );
    expect(
      JSON.parse(second.text).data.map((r: { id: string }) => r.id),
    ).toEqual([a.id]);
    expect(JSON.parse(second.text).nextCursor).toBeNull();
    expect(first.text + second.text).not.toContain("oc_connect_");
    expect(first.text + second.text).not.toContain("secretHash");
  });

  it("keeps an agent on this vault without using the one-use token", async () => {
    const standing = await make();
    const made = await connect(standing);
    const { createdAgentSchema } = await import("./agents");
    const agent = createdAgentSchema.parse(JSON.parse(made.text));
    const token = await makeOneUse({ name: "next", provider: "boat" });
    const kept = await call("POST", "/agents", {
      bearer: token.connectToken,
      body: {},
      headers: { "OneCLI-Agent-Credential": agent.credential },
    });
    expect(kept.status, kept.text).toBe(200);
    expect(JSON.parse(kept.text)).toMatchObject({
      id: agent.id,
      provider: null,
    });
    const row = await db.connectToken.findFirstOrThrow({
      where: { id: token.id, organizationId: ORG },
    });
    expect(row.usedAt).toBeNull();
    expect((await connect(token.connectToken)).status).toBe(201);
  });

  it("holds the 100-live-token cap, including concurrent creates, but ignores stopped tokens", async () => {
    const now = Date.now();
    await db.connectToken.createMany({
      data: Array.from({ length: 99 }, () => {
        const made = credentials.makeCredential("connect");
        return {
          organizationId: ORG,
          vaultId: VAULT,
          singleUse: true,
          tokenId: made.tokenId,
          secretHash: made.secretHash,
          expiresAt: new Date(now + 60_000),
          createdByUserId: USER,
        };
      }),
    });
    const pair = await Promise.all([
      call("POST", oneUsePath(), { body: {} }),
      call("POST", oneUsePath(), { body: {} }),
    ]);
    expect(pair.map((p) => p.status).sort()).toEqual([201, 409]);
    expect(
      await db.connectToken.count({
        where: {
          organizationId: ORG,
          vaultId: VAULT,
          singleUse: true,
          revokedAt: null,
          usedAt: null,
          expiresAt: { gt: new Date() },
        },
      }),
    ).toBe(100);
    await db.connectToken.updateMany({
      where: { organizationId: ORG, vaultId: VAULT, singleUse: true },
      data: { expiresAt: new Date(0) },
    });
    await makeOneUse();
    expect(
      (await call("POST", oneUsePath(), { body: { expiresInMinutes: 61 } }))
        .status,
    ).toBe(422);
    expect(
      (await call("POST", oneUsePath(), { body: { provider: "Not-valid" } }))
        .status,
    ).toBe(422);
  });

  it("refuses idempotency so a one-use token cannot be retained in an answer cache", async () => {
    const res = await call("POST", oneUsePath(), {
      body: {},
      headers: { "Idempotency-Key": "do-not-store" },
    });
    expect(res.status).toBe(400);
    expect(
      await db.connectToken.count({ where: { organizationId: ORG } }),
    ).toBe(0);
  });

  it("createdBy labels and mine are key-specific, including the key's one-use tokens", async () => {
    const { createManagingKey } =
      await import("../../services/managing-key-service");
    const keyA = await createManagingKey({
      organizationId: ORG,
      userId: USER,
      name: "manager A",
      permissions: ["manage"],
      expiresAt: null,
      createdVia: "api",
    });
    const keyB = await createManagingKey({
      organizationId: ORG,
      userId: USER,
      name: "manager B",
      permissions: ["manage"],
      expiresAt: null,
      createdVia: "api",
    });
    const a = await call("POST", "/agents", {
      bearer: keyA.token,
      body: { vaultId: VAULT, name: "a", provider: "boat" },
    });
    const b = await call("POST", "/agents", {
      bearer: keyB.token,
      body: { vaultId: VAULT, name: "b" },
    });
    expect(a.status, a.text).toBe(201);
    expect(b.status, b.text).toBe(201);
    const one = await makeOneUse({ name: "a-by-token" }, keyA.token);
    expect((await connect(one.connectToken)).status).toBe(201);
    const standing = await call("POST", tokenPath(VAULT), {
      bearer: keyA.token,
    });
    expect(standing.status, standing.text).toBe(201);
    const standingValue: string = JSON.parse(standing.text).connectToken;
    expect((await connect(standingValue, { name: "a-standing" })).status).toBe(
      201,
    );
    expect(
      (
        await call("POST", "/agents", {
          body: { vaultId: VAULT, name: "session" },
        })
      ).status,
    ).toBe(201);
    const { agentSchema } = await import("./agents");
    const read = async (bearer?: string) => {
      const res = await call("GET", "/agents?createdBy=me", { bearer });
      expect(res.status, res.text).toBe(200);
      const data: unknown[] = JSON.parse(res.text).data;
      return data.map((r) => agentSchema.parse(r));
    };
    const mine = await read(keyA.token);
    expect(mine.map((r) => r.name).sort()).toEqual(["a", "a-by-token"]);
    // The key is the caller's own and live: its id is told, to revoke it.
    expect(mine.find((r) => r.name === "a")?.createdBy).toEqual({
      via: "key",
      person: `${USER}@example.com`,
      keyName: "manager A",
      yourKey: { id: keyA.key.id, login: false, agentKind: null, live: true },
    });
    // Made with the key's token: that agent never held the key.
    expect(mine.find((r) => r.name === "a-by-token")?.createdBy).toEqual({
      via: "connect",
      person: `${USER}@example.com`,
      keyName: "manager A",
      yourKey: null,
    });
    expect((await read(keyB.token)).map((r) => r.name)).toEqual(["b"]);
    expect((await read()).map((r) => r.name).sort()).toEqual([
      "a",
      "a-by-token",
      "a-standing",
      "b",
      "session",
    ]);
    await db.user.update({ where: { id: USER }, data: { name: "The person" } });
    expect((await read(keyA.token))[0]?.createdBy?.person).toBe("The person");

    // Another person's key: its name is told, never its id.
    await db.managingKey.update({
      where: { id: keyB.key.id },
      data: { userId: OTHER },
    });
    // Read as the signed-in person, every agent: "b" is no longer theirs.
    const yourKeyOf = async (name: string) => {
      const res = await call("GET", "/agents");
      expect(res.status, res.text).toBe(200);
      const data: unknown[] = JSON.parse(res.text).data;
      const row = data
        .map((r) => agentSchema.parse(r))
        .find((r) => r.name === name);
      expect(row?.createdBy?.via).toBe("key");
      return row?.createdBy?.yourKey;
    };
    expect(await yourKeyOf("b")).toBeNull();
    const mineA = {
      id: keyA.key.id,
      login: false,
      agentKind: null,
      live: true,
    };
    expect(await yourKeyOf("a")).toEqual(mineA);
    // A login key says so, with the agent that signed in with it, and one
    // that has stopped says that too.
    await db.managingKey.update({
      where: { id: keyA.key.id },
      data: {
        createdVia: "cli_login",
        agentKind: "claude",
        expiresAt: new Date(Date.now() - 1000),
      },
    });
    const loginA = { ...mineA, login: true, agentKind: "claude" };
    expect(await yourKeyOf("a")).toEqual({ ...loginA, live: false });
    await db.managingKey.update({
      where: { id: keyA.key.id },
      data: { expiresAt: null },
    });
    expect(await yourKeyOf("a")).toEqual(loginA);
    await db.managingKey.update({
      where: { id: keyA.key.id },
      data: { revokedAt: new Date() },
    });
    expect(await yourKeyOf("a")).toEqual({ ...loginA, live: false });
    // Stopped or not, another person's key is still never told.
    await db.managingKey.update({
      where: { id: keyB.key.id },
      data: { revokedAt: new Date() },
    });
    expect(await yourKeyOf("b")).toBeNull();
  });

  it("mine with an old key answers for that key only, never for another person's old key", async () => {
    // Every old key has a row and an id of its own, so it answers for
    // itself, as a new key does: not for the agents its person made in the
    // dashboard, and never for the agents another person's old key made.
    await db.organizationMember.create({
      data: {
        organizationId: ORG,
        userId: OTHER,
        userEmail: `${OTHER}@example.com`,
        role: "owner",
      },
    });
    const olderKey = async (userId: string) => {
      const { randomBytes } = await import("node:crypto");
      const key = `oc_org_${randomBytes(32).toString("hex")}`;
      await seedOldKey({
        key,
        userId,
        organizationId: ORG,
        workspaceId: null,
      });
      return key;
    };
    const mineKey = await olderKey(USER);
    const othersKey = await olderKey(OTHER);
    const made = await call("POST", "/agents", {
      bearer: othersKey,
      body: { vaultId: VAULT, name: "other-person-older-key" },
    });
    expect(made.status, made.text).toBe(201);
    const own = await call("POST", "/agents", {
      body: { vaultId: VAULT, name: "mine-in-dashboard" },
    });
    expect(own.status, own.text).toBe(201);
    const byMine = await call("POST", "/agents", {
      bearer: mineKey,
      body: { vaultId: VAULT, name: "mine-by-old-key" },
    });
    expect(byMine.status, byMine.text).toBe(201);
    const { agentSchema } = await import("./agents");
    const mineOf = async (bearer: string) => {
      const res = await call("GET", "/agents?createdBy=me", { bearer });
      expect(res.status, res.text).toBe(200);
      const rows: unknown[] = JSON.parse(res.text).data;
      return rows.map((row) => agentSchema.parse(row).name);
    };
    expect(await mineOf(mineKey)).toEqual(["mine-by-old-key"]);
    expect(await mineOf(othersKey)).toEqual(["other-person-older-key"]);
  });

  it("since keeps the agents made at or after it, for mine and for a vault's list", async () => {
    const made = async (name: string) => {
      const res = await call("POST", "/agents", {
        body: { vaultId: VAULT, name },
      });
      expect(res.status, res.text).toBe(201);
      const id: string = JSON.parse(res.text).id;
      return id;
    };
    const old = await made("since-old");
    await made("since-new");
    const cut = new Date(Date.now() - 60 * 60 * 1000);
    await db.agent.update({
      where: { id: old },
      data: { createdAt: new Date(cut.getTime() - 1) },
    });
    const { agentSchema } = await import("./agents");
    const names = async (query: string) => {
      const res = await call("GET", `/agents?${query}`, {});
      expect(res.status, res.text).toBe(200);
      const rows: unknown[] = JSON.parse(res.text).data;
      return rows.map((row) => agentSchema.parse(row).name);
    };
    const since = encodeURIComponent(cut.toISOString());
    expect(await names(`createdBy=me&since=${since}`)).toEqual(["since-new"]);
    expect(await names(`vault=${VAULT}&since=${since}`)).toEqual(["since-new"]);
    // At the very millisecond: kept.
    const exact = encodeURIComponent(new Date(cut.getTime() - 1).toISOString());
    expect((await names(`createdBy=me&since=${exact}`)).sort()).toEqual([
      "since-new",
      "since-old",
    ]);
    expect((await call("GET", "/agents?since=yesterday", {})).status).toBe(422);
  });

  it.each([false, true])(
    "pages mine without repeats or another key's agents (lost vault access: %s)",
    async (lostAccess) => {
      const { createManagingKey } =
        await import("../../services/managing-key-service");
      const makeKey = (name: string) =>
        createManagingKey({
          organizationId: ORG,
          userId: USER,
          name,
          permissions: ["manage"],
          expiresAt: null,
          createdVia: "api",
        });
      const own = await makeKey("paged owner");
      const other = await makeKey("paged other");
      const expected: string[] = [];
      for (let i = 0; i < 5; i++) {
        for (const [key, name] of [
          [own, `paged-own-${i}`],
          [other, `paged-other-${i}`],
        ] as const) {
          const res = await call("POST", "/agents", {
            bearer: key.token,
            body: { vaultId: VAULT, name },
          });
          expect(res.status, res.text).toBe(201);
          if (key === own) expected.unshift(JSON.parse(res.text).id);
        }
      }
      // Another key has more than a hundred newer agents. A maker-first
      // query must skip them in SQL, not walk the organization's visible rows.
      for (let i = 0; i < 101; i++) {
        const res = await call("POST", "/agents", {
          bearer: other.token,
          body: { vaultId: VAULT, name: `paged-decoy-${i}` },
        });
        expect(res.status, res.text).toBe(201);
      }
      if (lostAccess) {
        for (let i = 0; i < 7; i++) {
          const res = await call("POST", "/agents", {
            bearer: own.token,
            body: { vaultId: VAULT2, name: `paged-hidden-${i}` },
          });
          expect(res.status, res.text).toBe(201);
        }
        denied.add(VAULT2);
      }
      const { agentSchema } = await import("./agents");
      const ids: string[] = [];
      let cursor: string | null = null;
      const sizes: number[] = [];
      for (let page = 0; page < 3; page++) {
        const suffix: string = cursor
          ? `&cursor=${encodeURIComponent(cursor)}`
          : "";
        const res = await call(
          "GET",
          `/agents?createdBy=me${lostAccess ? "" : `&vault=${VAULT}`}&q=paged-&limit=2${suffix}`,
          { bearer: own.token },
        );
        expect(res.status, res.text).toBe(200);
        const answer: { data: unknown[]; nextCursor: string | null } =
          JSON.parse(res.text);
        const rows = answer.data.map((row) => agentSchema.parse(row));
        expect(rows.every((row) => row.name?.startsWith("paged-own-"))).toBe(
          true,
        );
        ids.push(...rows.map((row) => row.id));
        sizes.push(rows.length);
        cursor = answer.nextCursor;
        if (page < 2) expect(cursor).not.toBeNull();
      }
      expect(sizes).toEqual([2, 2, 1]);
      expect(cursor).toBeNull();
      expect(ids).toEqual(expected);
      expect(new Set(ids).size).toBe(5);
    },
  );

  it("a one-use create is 409 on a vault with no access record and 503 without the pepper", async () => {
    await db.workspace.create({
      data: { id: BARE_VAULT, name: BARE_VAULT, organizationId: ORG },
    });
    expect(
      (await call("POST", oneUsePath(BARE_VAULT), { body: {} })).status,
    ).toBe(409);
    pepper.on = false;
    expect((await call("POST", oneUsePath(), { body: {} })).status).toBe(503);
    expect(
      await db.connectToken.count({ where: { organizationId: ORG } }),
    ).toBe(0);
  });

  it("a failed create rolls the token's use back with the agent", async () => {
    expect(
      (
        await call("POST", "/agents", {
          body: { vaultId: VAULT, name: "taken" },
        })
      ).status,
    ).toBe(201);
    const token = await makeOneUse({ name: "taken" });
    expect((await connect(token.connectToken)).status).toBe(409);
    const row = await db.connectToken.findFirstOrThrow({
      where: { id: token.id, organizationId: ORG },
    });
    expect(row.usedAt).toBeNull();
    expect(await db.agent.count({ where: { workspaceId: VAULT } })).toBe(1);
  });

  it("checks expiry again inside the create, not just when authenticating", async () => {
    const made = await makeOneUse();
    const { authenticateConnectToken } =
      await import("../../services/connect-token-auth");
    const principal = await authenticateConnectToken(made.connectToken);
    if (!principal) throw new Error("token did not authenticate");
    const requestStarted = new Date();
    await db.connectToken.update({
      where: { id: made.id },
      data: { expiresAt: new Date(0) },
    });
    const { connectAgent } =
      await import("../../services/agent-credential-service");
    const result = await connectAgent(
      {
        organizationId: ORG,
        vaultId: VAULT,
        runtime: "linux",
        creator: { kind: "connect", token: principal },
      },
      requestStarted,
    );
    expect(result).toEqual({ ok: false, reason: "token_stopped" });
    expect(await db.agent.count({ where: { workspaceId: VAULT } })).toBe(0);
  });

  it.each([
    { zone: "America/New_York", expired: true },
    { zone: "Asia/Jerusalem", expired: false },
  ])(
    "spends against UTC in $zone (expired: $expired)",
    async ({ zone, expired }) => {
      const made = await makeOneUse();
      const { authenticateConnectToken } =
        await import("../../services/connect-token-auth");
      const principal = await authenticateConnectToken(made.connectToken);
      if (!principal) throw new Error("token did not authenticate");
      if (expired) {
        await db.connectToken.update({
          where: { id: made.id },
          data: { expiresAt: new Date(Date.now() - 60_000) },
        });
      }
      const { connectAgentInTx } =
        await import("../../services/agent-credential-service");
      const before = Date.now();
      const result = await db.$transaction(async (tx) => {
        if (zone === "America/New_York") {
          await tx.$executeRaw`SET LOCAL TIME ZONE 'America/New_York'`;
        } else {
          await tx.$executeRaw`SET LOCAL TIME ZONE 'Asia/Jerusalem'`;
        }
        return connectAgentInTx(
          tx,
          {
            organizationId: ORG,
            vaultId: VAULT,
            runtime: "linux",
            creator: { kind: "connect", token: principal },
          },
          new Date(),
        );
      });
      const row = await db.connectToken.findUniqueOrThrow({
        where: { id: made.id },
      });
      if (expired) {
        expect(result).toEqual({ ok: false, reason: "token_stopped" });
        expect(row.usedAt).toBeNull();
        expect(await db.agent.count({ where: { workspaceId: VAULT } })).toBe(0);
      } else {
        expect(result.ok).toBe(true);
        expect(row.usedAt).not.toBeNull();
        expect(row.usedAt?.getTime()).toBeGreaterThanOrEqual(before - 1000);
        expect(row.usedAt?.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
        expect(await db.agent.count({ where: { workspaceId: VAULT } })).toBe(1);
      }
    },
  );

  it("is off until made", async () => {
    const res = await call("GET", tokenPath(VAULT));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({
      enabled: false,
      createdAt: null,
      lastUsedAt: null,
    });
  });

  it("shows the token once, stores only its hash, and never reads it back", async () => {
    const token = await make();
    expect(token).toMatch(TOKEN_SHAPE);

    const rows = await db.connectToken.findMany({ where: { vaultId: VAULT } });
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row?.secretHash).toBe(credentials.hashCredential(token));
    expect(row?.organizationId).toBe(ORG);
    expect(row?.createdByUserId).toBe(USER);
    expect(token).toContain(`oc_connect_${row?.tokenId}_`);
    expect(JSON.stringify(rows)).not.toContain(token);

    const read = await call("GET", tokenPath(VAULT));
    expect(read.status).toBe(200);
    expect(read.text).not.toContain("oc_connect_");
    expect(JSON.parse(read.text)).toMatchObject({
      enabled: true,
      lastUsedAt: null,
    });
    // The vault's own answer never carries it either.
    expect((await call("GET", `/vaults/${VAULT}`)).text).not.toContain(
      "oc_connect_",
    );
  });

  it("audits each change by the token's id, and no audit row or log line carries the token", async () => {
    const first = await make();
    const second = await make();
    expect((await call("DELETE", tokenPath(VAULT))).status).toBe(204);

    const audit = await db.auditLog.findMany({
      where: { organizationId: ORG, service: "connect-token" },
      orderBy: { createdAt: "asc" },
    });
    expect(audit.map((a) => a.action)).toEqual([
      "create",
      "regenerate",
      "delete",
    ]);
    const idOf = (token: string) => token.split("_")[2];
    expect(audit[0]?.metadata).toMatchObject({
      vaultId: VAULT,
      connectTokenId: idOf(first),
      replacedConnectTokenId: null,
    });
    expect(audit[1]?.metadata).toMatchObject({
      connectTokenId: idOf(second),
      replacedConnectTokenId: idOf(first),
    });
    expect(audit[2]?.metadata).toMatchObject({ connectTokenId: idOf(second) });

    const everyAudit = JSON.stringify(
      await db.auditLog.findMany({ where: { organizationId: ORG } }),
    );
    for (const token of [first, second]) {
      expect(everyAudit).not.toContain(token);
      expect(everyAudit).not.toContain(token.split("_")[3]);
    }
    expect(everyAudit).not.toContain("oc_connect_");

    // The sink is the logger the app writes to: a probe line reaches it.
    logger.info("probe-line");
    const logged = logLines.join("\n");
    expect(logged).toContain("probe-line");
    expect(logged).not.toContain("oc_connect_");
    for (const token of [first, second]) {
      expect(logged).not.toContain(token.split("_")[3]);
    }
  });

  it("making one again stops the old one at once: one live token per vault", async () => {
    const first = await make();
    const second = await make();
    expect(second).not.toBe(first);
    expect(await liveCount(VAULT)).toBe(1);
    const rows = await db.connectToken.findMany({
      where: { vaultId: VAULT },
      orderBy: { createdAt: "asc" },
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]?.revokedAt).not.toBeNull();
    expect(rows[1]?.revokedAt).toBeNull();
    expect(rows[1]?.secretHash).toBe(credentials.hashCredential(second));
  });

  it("two rotations at once still leave one live token", async () => {
    await make();
    const results = await Promise.all([
      call("POST", tokenPath(VAULT)),
      call("POST", tokenPath(VAULT)),
      call("POST", tokenPath(VAULT)),
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(await liveCount(VAULT)).toBe(1);
    expect(await db.connectToken.count({ where: { vaultId: VAULT } })).toBe(4);
  });

  it("turning it off stops it, and a second turn-off is 404", async () => {
    await make();
    expect((await call("DELETE", tokenPath(VAULT))).status).toBe(204);
    expect(await liveCount(VAULT)).toBe(0);
    expect(JSON.parse((await call("GET", tokenPath(VAULT))).text)).toEqual({
      enabled: false,
      createdAt: null,
      lastUsedAt: null,
    });
    expect((await call("DELETE", tokenPath(VAULT))).status).toBe(404);
  });

  it("another organization's vault answers 404 to all three, and nothing changes", async () => {
    await make();
    // A live token in the second organization, planted directly.
    const planted = credentials.makeCredential("connect");
    await db.connectToken.create({
      data: {
        organizationId: OTHER_ORG,
        vaultId: OTHER_VAULT,
        tokenId: planted.tokenId,
        secretHash: planted.secretHash,
        createdByUserId: OTHER,
      },
    });

    for (const method of ["GET", "POST", "DELETE"]) {
      // The first organization's member names the other's vault.
      const mine = await call(method, tokenPath(OTHER_VAULT));
      expect({ method, status: mine.status }).toEqual({ method, status: 404 });
      expect(mine.text).not.toContain(planted.tokenId);
      // The other organization's member names the first's vault.
      const theirs = await call(method, tokenPath(VAULT), {
        user: OTHER,
        org: OTHER_ORG,
      });
      expect({ method, status: theirs.status }).toEqual({
        method,
        status: 404,
      });
    }
    expect(await liveCount(VAULT)).toBe(1);
    expect(await liveCount(OTHER_VAULT)).toBe(1);
    expect(await db.connectToken.count()).toBeGreaterThanOrEqual(2);
    const other = await db.connectToken.findFirst({
      where: { vaultId: OTHER_VAULT },
    });
    expect(other?.secretHash).toBe(planted.secretHash);
    expect(other?.revokedAt).toBeNull();
  });

  it("a vault the caller cannot use answers 404 to all three", async () => {
    await make();
    denied.add(VAULT);
    for (const method of ["GET", "POST", "DELETE"]) {
      const res = await call(method, tokenPath(VAULT));
      expect({ method, status: res.status }).toEqual({ method, status: 404 });
    }
    expect(await liveCount(VAULT)).toBe(1);
    expect(await db.connectToken.count({ where: { vaultId: VAULT } })).toBe(1);
  });

  it("the database refuses a token whose organization is not its vault's", async () => {
    const made = credentials.makeCredential("connect");
    await expect(
      db.connectToken.create({
        data: {
          organizationId: OTHER_ORG,
          vaultId: VAULT,
          tokenId: made.tokenId,
          secretHash: made.secretHash,
        },
      }),
    ).rejects.toThrow();
    expect(await db.connectToken.count({ where: { vaultId: VAULT } })).toBe(0);
  });

  it("refuses Idempotency-Key, so the answer is never stored", async () => {
    const res = await call("POST", tokenPath(VAULT), {
      headers: { "idempotency-key": "retry-1" },
    });
    expect(res.status).toBe(400);
    expect(res.text).not.toContain("oc_connect_");
    expect(await db.connectToken.count({ where: { vaultId: VAULT } })).toBe(0);
    expect(
      await db.idempotencyKey.count({ where: { organizationId: ORG } }),
    ).toBe(0);
  });

  it("a connect token is never a person's credential: every person route refuses it", async () => {
    const token = await make();
    const one = await makeOneUse();
    const before = await db.connectToken.findMany({
      where: { vaultId: VAULT },
    });
    const routes: [string, string][] = [
      ["GET", tokenPath(VAULT)],
      ["POST", tokenPath(VAULT)],
      ["DELETE", tokenPath(VAULT)],
      ["POST", oneUsePath(VAULT)],
      ["GET", oneUsePath(VAULT)],
      ["DELETE", `${oneUsePath(VAULT)}/${one.id}`],
      ["GET", "/vaults"],
      ["GET", `/vaults/${VAULT}`],
      ["DELETE", `/vaults/${VAULT2}`],
      ["GET", "/keys"],
      ["GET", "/agents"],
      ["GET", "/me"],
    ];
    for (const bearer of [token, one.connectToken]) {
      for (const [method, path] of routes) {
        const res = await call(method, path, {
          bearer,
          body: method === "POST" ? {} : undefined,
        });
        expect({ method, path, status: res.status }).toEqual({
          method,
          path,
          status: 401,
        });
      }
      const v1 = await app.request("/v1/user", {
        headers: { authorization: `Bearer ${bearer}` },
      });
      expect(v1.status).toBe(401);
    }
    expect(
      (await db.connectToken.findUniqueOrThrow({ where: { id: one.id } }))
        .usedAt,
    ).toBeNull();
    expect(
      await db.connectToken.findMany({ where: { vaultId: VAULT } }),
    ).toEqual(before);
    expect(await db.workspace.count({ where: { id: VAULT2 } })).toBe(1);
  });

  it("a key needs manage: approve alone is 403, manage works, a live agent credential is 403", async () => {
    const keyWith = async (name: string, permissions: string[]) => {
      const made = credentials.makeCredential("key");
      await db.managingKey.create({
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
      return made.token;
    };
    const approveOnly = await keyWith("approve-only", ["approve"]);
    const manage = await keyWith("manage", ["manage"]);

    const madeOne = await makeOneUse({}, manage);
    const before = await db.connectToken.findMany({
      where: { vaultId: VAULT },
    });
    const routes: [string, string][] = [
      ["GET", tokenPath(VAULT)],
      ["POST", tokenPath(VAULT)],
      ["DELETE", tokenPath(VAULT)],
      ["POST", oneUsePath(VAULT)],
      ["GET", oneUsePath(VAULT)],
      ["DELETE", `${oneUsePath(VAULT)}/${madeOne.id}`],
    ];
    for (const [method, path] of routes) {
      const res = await call(method, path, {
        bearer: approveOnly,
        body: method === "POST" ? {} : undefined,
      });
      expect({ method, path, status: res.status }).toEqual({
        method,
        path,
        status: 403,
      });
    }
    expect(
      await db.connectToken.findMany({ where: { vaultId: VAULT } }),
    ).toEqual(before);

    const made = await call("POST", tokenPath(VAULT), { bearer: manage });
    expect(made.status).toBe(201);
    expect(
      (await call("GET", tokenPath(VAULT), { bearer: manage })).status,
    ).toBe(200);

    const agentMade = await call("POST", "/agents", {
      bearer: manage,
      body: { vaultId: VAULT, name: "access-pin-agent" },
    });
    expect(agentMade.status, agentMade.text).toBe(201);
    const { createdAgentSchema } = await import("./agents");
    const agent = createdAgentSchema.parse(
      JSON.parse(agentMade.text),
    ).credential;
    const beforeAgent = await db.connectToken.findMany({
      where: { vaultId: VAULT },
    });
    for (const [method, path] of routes) {
      const res = await call(method, path, {
        bearer: agent,
        body: method === "POST" ? {} : undefined,
      });
      expect({ method, path, status: res.status }).toEqual({
        method,
        path,
        status: 403,
      });
    }
    expect(
      await db.connectToken.findMany({ where: { vaultId: VAULT } }),
    ).toEqual(beforeAgent);
    expect(
      (await call("GET", oneUsePath(VAULT), { bearer: manage })).status,
    ).toBe(200);
    expect(
      (
        await call("DELETE", `${oneUsePath(VAULT)}/${madeOne.id}`, {
          bearer: manage,
        })
      ).status,
    ).toBe(204);
    expect(
      (await db.connectToken.findUniqueOrThrow({ where: { id: madeOne.id } }))
        .revokedAt,
    ).not.toBeNull();
    expect(await liveCount(VAULT)).toBe(1);
  });

  it("a vault with no access record takes no agents: 409, and no token", async () => {
    await db.workspace.create({
      data: { id: BARE_VAULT, name: BARE_VAULT, organizationId: ORG },
    });
    const res = await call("POST", tokenPath(BARE_VAULT));
    expect(res.status).toBe(409);
    expect(res.text).not.toContain("oc_connect_");
    expect(
      await db.connectToken.count({ where: { vaultId: BARE_VAULT } }),
    ).toBe(0);
    expect(
      await db.auditLog.count({
        where: { organizationId: ORG, service: "connect-token" },
      }),
    ).toBe(0);
  });

  it("answers 503 and makes nothing when the server cannot hash", async () => {
    pepper.on = false;
    const res = await call("POST", tokenPath(VAULT));
    expect(res.status).toBe(503);
    expect(await db.connectToken.count({ where: { vaultId: VAULT } })).toBe(0);
  });

  it("deleting the vault removes its tokens, and leaves the other vault's", async () => {
    await make(VAULT);
    await make(VAULT2);
    expect((await call("DELETE", `/vaults/${VAULT2}`)).status).toBe(204);
    expect(await db.connectToken.count({ where: { vaultId: VAULT2 } })).toBe(0);
    expect(await liveCount(VAULT)).toBe(1);
  });
});
