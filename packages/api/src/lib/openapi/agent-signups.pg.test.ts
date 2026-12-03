// No edition pin: it runs in both CI lanes. A stand-in access checker (any
// member may use any vault of their organization, but for the ones this
// suite denies) keeps one law in both. The real checker is private.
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
 * `/v2/agent-signups` on REAL PostgreSQL, through the real HTTP stack: an
 * agent with no credential starts a sign-up, a signed-in person approves or
 * denies it, and the agent collects its credential once.
 *
 * Time is moved by writing the row's own columns (`expiresAt`,
 * `lastPolledAt`, a counter's `lockedUntil`), never by waiting.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();
const P = "signupproof-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const USER = `${P}user`;
const OTHER = `${P}other`;
const VAULT = `${P}v`;
const VAULT2 = `${P}v2`;
const BARE_VAULT = `${P}bare`;
const OTHER_VAULT = `${P}ov`;
const CREDENTIAL_SHAPE = /^oc_agent_[a-z2-7]{12}_[0-9A-Za-z]{43}$/;
const CODE_SHAPE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const POLL_TOKEN_SHAPE = /^oc_poll_[0-9A-Za-z]{43}$/;
const MINUTE = 60_000;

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
let signups: typeof import("../../services/agent-signup-service.js");

const denied = new Set<string>();

/** The build's limit on agents, as a switch: a stand-in for the real one. */
const limit = { reached: false };

/**
 * Holds every caller of the limit check until `open` is called, and says
 * when a given number of them are waiting. For a race with no sleeps.
 */
const gate: {
  held: Promise<void> | null;
  waiting: number;
  watchers: { callers: number; resolve: () => void }[];
} = { held: null, waiting: 0, watchers: [] };

const closeGate = () => {
  let open = () => {};
  gate.held = new Promise<void>((resolve) => {
    open = resolve;
  });
  gate.waiting = 0;
  gate.watchers = [];
  return {
    /** Resolves once this many callers are held. */
    whenWaiting: (callers: number) =>
      new Promise<void>((resolve) => {
        if (gate.waiting >= callers) resolve();
        else gate.watchers.push({ callers, resolve });
      }),
    open: () => {
      gate.held = null;
      open();
    },
  };
};

let addressCounter = 0;
/** A client address no other test uses, so each has its own create count. */
const freshAddress = () => {
  addressCounter += 1;
  return `203.0.113.${String(addressCounter)}`;
};

/**
 * The header the caller's address reaches the routes in: the connection
 * address the api-server sets in front of them. A caller cannot set it.
 * The same in both lanes: this app is given no reader of its own.
 */
const fromAddress = (address: string): Record<string, string> => ({
  "x-onecli-peer-ip": address,
});

interface CallOptions {
  /** A bearer credential. Unset with `user`: that person's session. */
  bearer?: string;
  /** The signed-in person. Unset with no bearer: no credential at all. */
  user?: string;
  org?: string;
  headers?: Record<string, string>;
}

interface Answer {
  status: number;
  text: string;
  retryAfter: string | null;
  cacheControl: string | null;
}

const call = async (
  method: string,
  path: string,
  body?: unknown,
  options: CallOptions = {},
): Promise<Answer> => {
  const authorization = options.bearer
    ? `Bearer ${options.bearer}`
    : options.user
      ? `Bearer s-${options.user}`
      : null;
  const res = await app.request(path.startsWith("/v1") ? path : `/v2${path}`, {
    method,
    headers: {
      ...(authorization === null ? {} : { authorization }),
      ...(options.user && !options.bearer
        ? { "x-organization-id": options.org ?? ORG }
        : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...options.headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: res.status,
    text: await res.text(),
    retryAfter: res.headers.get("retry-after"),
    cacheControl: res.headers.get("cache-control"),
  };
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const bodyOf = (res: Answer): Record<string, unknown> => {
  const body: unknown = JSON.parse(res.text);
  if (!isRecord(body)) throw new Error("the answer is not an object");
  return body;
};

const text = (body: Record<string, unknown>, field: string): string => {
  const value = body[field];
  if (typeof value !== "string") throw new Error(`no ${field} in the answer`);
  return value;
};

/** The `/v2` error code of a refusal, with its status. */
const refusal = (res: Answer): { status: number; code: string } => {
  const error = bodyOf(res).error;
  if (!isRecord(error)) throw new Error("not the /v2 error shape");
  return { status: res.status, code: text(error, "code") };
};

/** The `/v2` error message of a refusal. */
const messageOf = (res: Answer): string => {
  const error = bodyOf(res).error;
  if (!isRecord(error)) throw new Error("not the /v2 error shape");
  return text(error, "message");
};

interface Started {
  id: string;
  userCode: string;
  pollToken: string;
  verificationUrl: string;
  expiresAt: string;
  interval: number;
}

const start = async (
  body: Record<string, unknown> = { name: "scout", runtime: "linux" },
  address = freshAddress(),
): Promise<Started> => {
  const res = await call("POST", "/agent-signups", body, {
    headers: fromAddress(address),
  });
  expect(res.status).toBe(201);
  const answer = bodyOf(res);
  const interval = answer.interval;
  if (typeof interval !== "number") throw new Error("no interval");
  return {
    id: text(answer, "id"),
    userCode: text(answer, "userCode"),
    pollToken: text(answer, "pollToken"),
    verificationUrl: text(answer, "verificationUrl"),
    expiresAt: text(answer, "expiresAt"),
    interval,
  };
};

const poll = (signup: Pick<Started, "id" | "pollToken">) =>
  call("POST", `/agent-signups/${signup.id}/token`, {
    pollToken: signup.pollToken,
  });

/** Moves the last poll back, so the next one is not too soon. */
const waitOutInterval = (id: string) =>
  db.agentSignup.update({
    where: { id },
    data: { lastPolledAt: new Date(Date.now() - 10 * MINUTE) },
  });

const verify = (userCode: string, options: CallOptions = { user: USER }) =>
  call("POST", "/agent-signups/verify", { userCode }, options);

const approve = (
  signup: Pick<Started, "id" | "userCode">,
  vaultId: string,
  options: CallOptions = { user: USER },
) =>
  call(
    "POST",
    `/agent-signups/${signup.id}/approve`,
    { userCode: signup.userCode, vaultId },
    options,
  );

const deny = (
  signup: Pick<Started, "id" | "userCode">,
  options: CallOptions = { user: USER },
) =>
  call(
    "POST",
    `/agent-signups/${signup.id}/deny`,
    { userCode: signup.userCode },
    options,
  );

/** A code of the right shape that no sign-up has. */
const wrongCode = (n: number) =>
  `BBBB-BBB${"BCDFGHJKLMNPQRSTVWXZ"[n % 20] ?? "B"}`;

const agentsIn = (vault: string) =>
  db.agent.count({ where: { workspaceId: vault } });

const everyAgent = () =>
  db.agent.count({
    where: { workspaceId: { in: [VAULT, VAULT2, BARE_VAULT, OTHER_VAULT] } },
  });

const personRow = (user: string) =>
  db.signupThrottle.findUnique({ where: { key: `person:${user}` } });

describe.skipIf(!PROOF_URL)("/v2/agent-signups (real PostgreSQL)", () => {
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
    signups = await import("../../services/agent-signup-service.js");
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    initSessionEnforcer(async () => null);
    const { initResourceHooks } = await import("../../providers/index.js");
    const { ServiceError } = await import("../../services/errors.js");
    initResourceHooks({
      beforeCreateAgent: async () => {
        if (limit.reached) {
          throw new ServiceError("FORBIDDEN", "Agent limit reached.");
        }
        if (gate.held) {
          const held = gate.held;
          gate.waiting += 1;
          for (const watcher of gate.watchers) {
            if (gate.waiting >= watcher.callers) watcher.resolve();
          }
          await held;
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
          // A pass-through: the build's own throttle is tested in
          // `private/signup-throttle.cloud.test.ts`, and its place below.
          signupThrottle: async (_c, next) => next(),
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
    // Only this suite writes these two tables.
    await db.agentSignup.deleteMany({});
    await db.signupThrottle.deleteMany({});
    await db.auditLog.deleteMany({ where: { organizationId: orgs } });
    await db.auditLog.deleteMany({ where: { userId: { in: [USER, OTHER] } } });
    await db.managingKey.deleteMany({ where: { organizationId: orgs } });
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
    gate.held = null;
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
    // A vault with no access record: it takes no agents.
    await db.workspace.create({
      data: { id: BARE_VAULT, name: BARE_VAULT, organizationId: ORG },
    });
  });

  afterAll(async () => {
    if (db) await clean();
    const { initResourceHooks } = await import("../../providers/index.js");
    initResourceHooks(null);
    vi.unstubAllGlobals();
    await db?.$disconnect();
  });

  /** Starts, approves and collects. The agent's own answer. */
  const connect = async (vault = VAULT, name = "scout") => {
    const signup = await start({ name, runtime: "linux" });
    expect((await approve(signup, vault)).status).toBe(200);
    const res = await poll(signup);
    expect(res.status).toBe(200);
    return { signup, agent: bodyOf(res) };
  };

  describe("where the agent is told to send its calls", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("http and the plain address by default", async () => {
      vi.stubEnv("ONECLI_AGENT_PROXY_ADDRESS", "gw.example.test:10255");
      const { agent } = await connect();
      expect(agent.gateway).toEqual({
        address: "gw.example.test:10255",
        scheme: "http",
      });
    });

    it("https and the TLS address when the deployment sends agents over TLS", async () => {
      vi.stubEnv("ONECLI_AGENT_PROXY_ADDRESS", "gw.example.test:10255");
      vi.stubEnv("ONECLI_AGENT_PROXY_SCHEME", "https");
      vi.stubEnv("ONECLI_AGENT_PROXY_TLS_ADDRESS", "gw.example.test:443");
      const { agent } = await connect();
      expect(agent.gateway).toEqual({
        address: "gw.example.test:443",
        scheme: "https",
      });
    });
  });

  describe("the whole flow", () => {
    it("start, look up, approve, collect: one agent on the picked vault, its credential shown once", async () => {
      const signup = await start({ name: "scout", runtime: "docker" });
      expect(signup.userCode).toMatch(CODE_SHAPE);
      expect(signup.pollToken).toMatch(POLL_TOKEN_SHAPE);
      expect(signup.interval).toBe(5);
      expect(new URL(signup.verificationUrl).pathname).toBe("/connect-agent");
      expect(signup.verificationUrl).not.toContain(signup.userCode);
      const life = new Date(signup.expiresAt).getTime() - Date.now();
      expect(life).toBeGreaterThan(14 * MINUTE);
      expect(life).toBeLessThanOrEqual(15 * MINUTE);

      expect(refusal(await poll(signup))).toEqual({
        status: 400,
        code: "authorization_pending",
      });

      const seen = await verify(signup.userCode);
      expect(seen.status).toBe(200);
      expect(bodyOf(seen)).toEqual({
        id: signup.id,
        name: "scout",
        runtime: "docker",
        expiresAt: signup.expiresAt,
      });

      expect((await approve(signup, VAULT2)).status).toBe(200);
      // Approved, and nothing made yet: the agent is made at the collect.
      expect(await everyAgent()).toBe(0);

      await waitOutInterval(signup.id);
      const res = await poll(signup);
      expect(res.status).toBe(200);
      const agent = bodyOf(res);
      expect(agent).toMatchObject({
        name: "scout",
        vaultId: VAULT2,
        runtime: "docker",
        expiresAt: null,
      });
      expect(text(agent, "credential")).toMatch(CREDENTIAL_SHAPE);
      expect(agent.gateway).toEqual({
        address: expect.any(String),
        scheme: "http",
      });
      expect(await agentsIn(VAULT2)).toBe(1);
      expect(await agentsIn(VAULT)).toBe(0);

      // It is in the vault's list, as any agent.
      const listed = await call("GET", `/agents?vault=${VAULT2}`, undefined, {
        user: USER,
      });
      expect(listed.status).toBe(200);
      expect(listed.text).toContain(text(agent, "id"));
      expect(listed.text).not.toContain(text(agent, "credential"));
    });

    it("the agent is made by the shared create: same rows, created_via signup, audited with the person who approved", async () => {
      const { signup, agent } = await connect(VAULT, "audited");
      const credential = text(agent, "credential");
      const tokenId = credential.split("_")[2] ?? "";

      const row = await db.agentCredential.findUnique({ where: { tokenId } });
      expect(row).toMatchObject({
        organizationId: ORG,
        agentId: text(agent, "id"),
        createdVia: "signup",
        createdBy: USER,
        revokedAt: null,
      });
      expect(row?.secretHash).toBe(credentials.hashCredential(credential));
      expect(
        await db.agentProfile.count({ where: { agentId: text(agent, "id") } }),
      ).toBe(1);

      const audits = await db.auditLog.findMany({
        where: { organizationId: ORG, service: "agent" },
      });
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: "create",
        status: "success",
        actorKind: "user",
        userId: USER,
        userEmail: `${USER}@example.com`,
        workspaceId: VAULT,
      });
      expect(audits[0]?.metadata).toMatchObject({
        agentId: text(agent, "id"),
        name: "audited",
        vaultId: VAULT,
        via: "signup",
        signupId: signup.id,
        credentialId: tokenId,
      });
      const everyAudit = JSON.stringify(audits);
      expect(everyAudit).not.toContain(credential);
      expect(everyAudit).not.toContain(signup.pollToken);
      expect(everyAudit).not.toContain(signup.userCode);
    });

    it("picks a name from the runtime when the agent sends none", async () => {
      const signup = await start({ runtime: "docker" });
      expect(bodyOf(await verify(signup.userCode)).name).toBeNull();
      expect((await approve(signup, VAULT)).status).toBe(200);
      const res = await poll(signup);
      expect(res.status).toBe(200);
      expect(text(bodyOf(res), "name")).toMatch(/^docker-[0-9a-f]{4}$/);
    });

    it("keeps which agent it says it is for the agent it makes, and never shows it to the person deciding", async () => {
      const signup = await start({
        name: "labelled",
        runtime: "macos",
        kind: "claude",
      });
      // The approval screen shows no self-declared kind: a stranger's
      // sign-up could borrow a trusted agent's name for it.
      expect(bodyOf(await verify(signup.userCode))).not.toHaveProperty("kind");
      expect((await approve(signup, VAULT)).status).toBe(200);
      const res = await poll(signup);
      expect(res.status).toBe(200);
      const agent = bodyOf(res);
      expect(agent).toMatchObject({ runtime: "macos", kind: "claude" });
      expect(
        await db.agent.findUnique({
          where: { id: text(agent, "id") },
          select: { kind: true },
        }),
      ).toEqual({ kind: "claude" });

      // No kind sent: not known, as before.
      const { agent: plain } = await connect(VAULT, "plain");
      expect(plain.kind).toBeNull();
    });

    it("the code is read with or without its dash, in any case, with spaces", async () => {
      const signup = await start();
      const bare = signup.userCode.replace("-", "");
      for (const typed of [
        bare,
        bare.toLowerCase(),
        ` ${signup.userCode.toLowerCase()} `,
        `${bare.slice(0, 4)} ${bare.slice(4)}`,
      ]) {
        expect({ typed, status: (await verify(typed)).status }).toEqual({
          typed,
          status: 200,
        });
      }
      expect(await personRow(USER)).toBeNull();
    });
  });

  describe("deny, expiry, used once", () => {
    it("a denied sign-up makes nothing, and the agent hears access_denied", async () => {
      const signup = await start();
      expect((await deny(signup)).status).toBe(200);
      expect(refusal(await poll(signup))).toEqual({
        status: 400,
        code: "access_denied",
      });
      expect(await everyAgent()).toBe(0);
      // Decided once: it can no longer be approved, and the code is spent.
      expect((await approve(signup, VAULT)).status).toBe(404);
      expect((await verify(signup.userCode)).status).toBe(404);
      await waitOutInterval(signup.id);
      expect(refusal(await poll(signup)).code).toBe("access_denied");
      expect(await everyAgent()).toBe(0);
    });

    it("an expired sign-up answers expired_token, and its code is no longer live", async () => {
      const signup = await start();
      await db.agentSignup.update({
        where: { id: signup.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expect(refusal(await poll(signup))).toEqual({
        status: 400,
        code: "expired_token",
      });
      expect((await verify(signup.userCode)).status).toBe(404);
      expect((await approve(signup, VAULT)).status).toBe(404);
      expect((await deny(signup)).status).toBe(404);
      expect(await everyAgent()).toBe(0);
    });

    it("a sign-up approved and never collected in time makes nothing", async () => {
      const signup = await start();
      expect((await approve(signup, VAULT)).status).toBe(200);
      await db.agentSignup.update({
        where: { id: signup.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expect(refusal(await poll(signup)).code).toBe("expired_token");
      expect(await everyAgent()).toBe(0);
    });

    it("is used once: a second poll, approval or denial after the collect gives nothing more", async () => {
      const { signup, agent } = await connect();
      await waitOutInterval(signup.id);
      const again = await poll(signup);
      expect(refusal(again)).toEqual({ status: 400, code: "expired_token" });
      expect(again.text).not.toContain(text(agent, "credential"));
      expect(again.text).not.toContain("oc_agent_");
      expect((await approve(signup, VAULT2)).status).toBe(404);
      expect((await deny(signup)).status).toBe(404);
      expect((await verify(signup.userCode)).status).toBe(404);
      expect(await everyAgent()).toBe(1);
      expect(
        await db.agentSignup.findUnique({ where: { id: signup.id } }),
      ).toMatchObject({ status: "used", agentId: text(agent, "id") });
    });

    it("a second approval of one sign-up is refused, and the first vault stands", async () => {
      const signup = await start();
      expect((await approve(signup, VAULT)).status).toBe(200);
      expect((await approve(signup, VAULT2)).status).toBe(404);
      expect((await deny(signup)).status).toBe(404);
      const res = await poll(signup);
      expect(bodyOf(res).vaultId).toBe(VAULT);
      expect(await agentsIn(VAULT2)).toBe(0);
    });

    it("an approval and a denial at once decide it once", async () => {
      const signup = await start();
      const answers = await Promise.all([approve(signup, VAULT), deny(signup)]);
      expect(answers.map((a) => a.status).sort()).toEqual([200, 404]);
      const row = await db.agentSignup.findUnique({
        where: { id: signup.id },
      });
      expect(["approved", "denied"]).toContain(row?.status);
    });

    it("two polls at once after the approval make one agent and show one credential", async () => {
      const signup = await start();
      expect((await approve(signup, VAULT)).status).toBe(200);
      const answers = await Promise.all([poll(signup), poll(signup)]);
      expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
      expect(answers.filter((a) => a.text.includes("oc_agent_"))).toHaveLength(
        1,
      );
      expect(await everyAgent()).toBe(1);
      expect(
        await db.agentCredential.count({ where: { organizationId: ORG } }),
      ).toBe(1);
    });
    it("two collects that both get past the interval make one agent", async () => {
      // No name: a second create would not be stopped by the name rule.
      const signup = await start({ runtime: "linux" });
      expect((await approve(signup, VAULT)).status).toBe(200);
      const now = Date.now();
      // Each poll is held just before the create, already past the interval
      // check. The second starts once the first is held, 10 seconds later
      // on the clock, so it is not too soon either.
      const held = closeGate();
      const first = signups.pollSignup(
        signup.id,
        signup.pollToken,
        new Date(now),
      );
      await held.whenWaiting(1);
      const second = signups.pollSignup(
        signup.id,
        signup.pollToken,
        new Date(now + 10_000),
      );
      await held.whenWaiting(2);
      held.open();
      const results = await Promise.all([first, second]);
      expect(results.map((r) => r.kind).sort()).toEqual(["agent", "expired"]);
      expect(await everyAgent()).toBe(1);
      expect(
        await db.agentCredential.count({ where: { organizationId: ORG } }),
      ).toBe(1);
    });
  });

  describe("the poll token", () => {
    it("is needed: no token, a wrong one, another sign-up's, or an unknown id gives nothing", async () => {
      const signup = await start();
      const other = await start();
      expect((await approve(signup, VAULT)).status).toBe(200);

      const path = `/agent-signups/${signup.id}/token`;
      expect((await call("POST", path, {})).status).toBe(422);
      expect((await call("POST", path)).status).toBe(422);
      for (const pollToken of [
        other.pollToken,
        `${signup.pollToken.slice(0, -1)}${signup.pollToken.endsWith("0") ? "1" : "0"}`,
        signup.userCode,
        "oc_poll_",
      ]) {
        const res = await call("POST", path, { pollToken });
        expect(refusal(res)).toEqual({ status: 401, code: "unauthenticated" });
        expect(res.text).not.toContain("oc_agent_");
      }
      // An unknown id reads the same as a wrong token.
      expect(
        refusal(
          await call("POST", "/agent-signups/no-such-id/token", {
            pollToken: signup.pollToken,
          }),
        ),
      ).toEqual({ status: 401, code: "unauthenticated" });
      // A signed-in person who knows the code and the id still gets nothing.
      const asPerson = await call(
        "POST",
        path,
        { pollToken: signup.userCode },
        { user: USER },
      );
      expect(asPerson.status).toBe(401);
      expect(await everyAgent()).toBe(0);

      // None of that spent the sign-up: its holder still collects.
      expect((await poll(signup)).status).toBe(200);
    });

    it("neither the code nor the poll token is stored: the row holds a keyed hash of each", async () => {
      const signup = await start();
      const bare = signup.userCode.replace("-", "");
      const row = await db.agentSignup.findUnique({
        where: { id: signup.id },
      });
      const stored = JSON.stringify(row);
      for (const secret of [signup.userCode, bare, signup.pollToken]) {
        expect(stored).not.toContain(secret);
      }
      expect(row?.pollTokenHash).toBe(
        credentials.hashCredential(signup.pollToken),
      );
      expect(row?.userCodeHash).toMatch(/^[0-9a-f]{64}$/);
      // Not the plain hash of the code either: it has a label of its own.
      expect(row?.userCodeHash).not.toBe(credentials.hashCredential(bare));
      expect(row).toMatchObject({
        organizationId: null,
        vaultId: null,
        status: "pending",
      });
    });

    it("the create takes no credential and no Idempotency-Key, and refuses an unknown field or runtime", async () => {
      const headers = fromAddress(freshAddress());
      expect(
        (
          await call(
            "POST",
            "/agent-signups",
            { runtime: "linux" },
            { headers: { ...headers, "idempotency-key": "k1" } },
          )
        ).status,
      ).toBe(400);
      for (const body of [
        { runtime: "toaster" },
        { runtime: "linux", vaultId: VAULT },
        { runtime: "linux", name: "" },
        { runtime: "linux", name: "x".repeat(65) },
        { runtime: "linux", kind: "Claude Code!" },
        { runtime: "linux", kind: "x".repeat(33) },
      ]) {
        expect(
          (await call("POST", "/agent-signups", body, { headers })).status,
        ).toBe(422);
      }
      expect(await db.agentSignup.count()).toBe(0);
    });
  });

  describe("slow_down", () => {
    it("a poll that comes too soon is slow_down, and each one adds 5 seconds", async () => {
      const signup = await start();
      expect(refusal(await poll(signup)).code).toBe("authorization_pending");

      const hasty = await poll(signup);
      expect(refusal(hasty)).toEqual({ status: 400, code: "slow_down" });
      expect(hasty.retryAfter).toBe("10");
      const hastier = await poll(signup);
      expect(refusal(hastier).code).toBe("slow_down");
      expect(hastier.retryAfter).toBe("15");
      expect(
        (await db.agentSignup.findUnique({ where: { id: signup.id } }))
          ?.pollIntervalSeconds,
      ).toBe(15);

      // 12 seconds on is still too soon for an interval of 15.
      await db.agentSignup.update({
        where: { id: signup.id },
        data: { lastPolledAt: new Date(Date.now() - 12_000) },
      });
      expect(refusal(await poll(signup)).code).toBe("slow_down");
      // 21 seconds on is not, for the interval of 20 it has now.
      await db.agentSignup.update({
        where: { id: signup.id },
        data: { lastPolledAt: new Date(Date.now() - 21_000) },
      });
      expect(refusal(await poll(signup)).code).toBe("authorization_pending");
    });

    it("a hasty poll never collects: the credential waits for a poll in time", async () => {
      const signup = await start();
      expect(refusal(await poll(signup)).code).toBe("authorization_pending");
      expect((await approve(signup, VAULT)).status).toBe(200);
      const hasty = await poll(signup);
      expect(refusal(hasty).code).toBe("slow_down");
      expect(hasty.text).not.toContain("oc_agent_");
      expect(await everyAgent()).toBe(0);
      await waitOutInterval(signup.id);
      expect((await poll(signup)).status).toBe(200);
    });
  });

  describe("wrong codes", () => {
    it("6 wrong codes give the lock: 5 are counted, then the field is locked for 15 minutes, even for the right code", async () => {
      const signup = await start();
      for (let n = 0; n < 5; n += 1) {
        expect(refusal(await verify(wrongCode(n)))).toEqual({
          status: 404,
          code: "not_found",
        });
      }
      const sixth = await verify(wrongCode(5));
      expect(refusal(sixth)).toEqual({ status: 429, code: "rate_limited" });
      const wait = Number(sixth.retryAfter);
      expect(wait).toBeGreaterThan(14 * 60);
      expect(wait).toBeLessThanOrEqual(15 * 60);

      // The right code is refused too, on every call that takes one.
      expect((await verify(signup.userCode)).status).toBe(429);
      expect((await approve(signup, VAULT)).status).toBe(429);
      expect((await deny(signup)).status).toBe(429);
      expect(
        (await db.agentSignup.findUnique({ where: { id: signup.id } }))?.status,
      ).toBe("pending");
      expect(await personRow(USER)).toMatchObject({ count: 5 });

      // Another person is not locked by this one's guesses.
      expect(
        (await verify(signup.userCode, { user: OTHER, org: OTHER_ORG })).status,
      ).toBe(200);

      // Once the lock is over, the code works and the count starts again.
      await db.signupThrottle.update({
        where: { key: `person:${USER}` },
        data: { lockedUntil: new Date(Date.now() - 1000) },
      });
      expect((await verify(signup.userCode)).status).toBe(200);
      expect((await verify(wrongCode(6))).status).toBe(404);
      expect(await personRow(USER)).toMatchObject({
        count: 1,
        lockedUntil: null,
      });
    });

    it("6 guesses sent at once: exactly 5 are counted before the lock", async () => {
      const answers = await Promise.all(
        [0, 1, 2, 3, 4, 5].map((n) => verify(wrongCode(n))),
      );
      const statuses = answers.map((a) => a.status).sort();
      expect(statuses).toEqual([404, 404, 404, 404, 404, 429]);
      const row = await personRow(USER);
      expect(row?.count).toBe(5);
      expect(row?.lockedUntil?.getTime()).toBeGreaterThan(Date.now());
    });

    it("a wrong code counts on all three calls, and so does a right code sent for another sign-up", async () => {
      const signup = await start();
      const other = await start();
      expect((await verify(wrongCode(0))).status).toBe(404);
      expect(
        (await approve({ id: signup.id, userCode: wrongCode(1) }, VAULT))
          .status,
      ).toBe(404);
      expect(
        (await deny({ id: signup.id, userCode: wrongCode(2) })).status,
      ).toBe(404);
      // The other sign-up's code, on this sign-up's path.
      expect(
        (await approve({ id: signup.id, userCode: other.userCode }, VAULT))
          .status,
      ).toBe(404);
      expect((await verify("not a code")).status).toBe(404);
      expect(await personRow(USER)).toMatchObject({ count: 5 });
      expect((await verify(signup.userCode)).status).toBe(429);
      const rows = await db.agentSignup.findMany({
        where: { id: { in: [signup.id, other.id] } },
      });
      expect(rows.map((r) => r.status)).toEqual(["pending", "pending"]);
    });

    it("wrong codes older than 15 minutes are forgotten", async () => {
      for (let n = 0; n < 4; n += 1) {
        expect((await verify(wrongCode(n))).status).toBe(404);
      }
      await db.signupThrottle.update({
        where: { key: `person:${USER}` },
        data: { windowStart: new Date(Date.now() - 16 * MINUTE) },
      });
      expect((await verify(wrongCode(4))).status).toBe(404);
      expect(await personRow(USER)).toMatchObject({
        count: 1,
        lockedUntil: null,
      });
    });

    it("a right code refused for its vault is not a wrong try", async () => {
      const signup = await start();
      denied.add(VAULT2);
      for (let n = 0; n < 6; n += 1) {
        expect((await approve(signup, VAULT2)).status).toBe(404);
      }
      expect(await personRow(USER)).toBeNull();
      expect((await approve(signup, VAULT)).status).toBe(200);
    });
  });

  describe("the vault", () => {
    it("a code typed in another org makes the agent in that person's vault", async () => {
      // The agent's own people are in ORG. Nothing on the sign-up says so.
      const signup = await start({ name: "wanderer", runtime: "linux" });
      const asOther = { user: OTHER, org: OTHER_ORG };
      expect((await verify(signup.userCode, asOther)).status).toBe(200);
      // The person of OTHER_ORG cannot pick a vault of ORG.
      expect(refusal(await approve(signup, VAULT, asOther))).toEqual({
        status: 404,
        code: "not_found",
      });
      expect((await approve(signup, OTHER_VAULT, asOther)).status).toBe(200);
      const res = await poll(signup);
      expect(res.status).toBe(200);
      expect(bodyOf(res).vaultId).toBe(OTHER_VAULT);
      expect(await agentsIn(OTHER_VAULT)).toBe(1);
      expect(await agentsIn(VAULT)).toBe(0);
      expect(await agentsIn(VAULT2)).toBe(0);
      expect(
        await db.agentCredential.findFirst({
          where: { agentId: text(bodyOf(res), "id") },
          select: { organizationId: true, createdBy: true },
        }),
      ).toEqual({ organizationId: OTHER_ORG, createdBy: OTHER });
      expect(
        await db.auditLog.count({
          where: { organizationId: ORG, service: "agent" },
        }),
      ).toBe(0);
    });

    it("a vault the person cannot use answers 404, as one that does not exist, and the sign-up stays open", async () => {
      const signup = await start();
      denied.add(VAULT2);
      const cannotUse = await approve(signup, VAULT2);
      const noSuch = await approve(signup, `${P}no-such-vault`);
      const anothers = await approve(signup, OTHER_VAULT);
      for (const res of [cannotUse, noSuch, anothers]) {
        expect(refusal(res)).toEqual({ status: 404, code: "not_found" });
      }
      // One message for all three: none can be told from the others.
      expect(new Set([cannotUse, noSuch, anothers].map(messageOf)).size).toBe(
        1,
      );
      expect(await everyAgent()).toBe(0);
      expect(
        await db.agentSignup.findUnique({ where: { id: signup.id } }),
      ).toMatchObject({ status: "pending", vaultId: null });
      expect(refusal(await poll(signup)).code).toBe("authorization_pending");
    });

    it("approval refuses a closed vault, a taken name or a limit, sign-up stays open", async () => {
      const signup = await start({ name: "scout", runtime: "linux" });
      expect(refusal(await approve(signup, BARE_VAULT))).toEqual({
        status: 409,
        code: "conflict",
      });
      await connect(VAULT, "scout");
      expect(refusal(await approve(signup, VAULT))).toEqual({
        status: 409,
        code: "conflict",
      });
      limit.reached = true;
      expect(refusal(await approve(signup, VAULT2))).toEqual({
        status: 403,
        code: "forbidden",
      });
      limit.reached = false;
      expect(
        (await db.agentSignup.findUnique({ where: { id: signup.id } }))?.status,
      ).toBe("pending");
      // The same name is free on another vault.
      expect((await approve(signup, VAULT2)).status).toBe(200);
      expect(await personRow(USER)).toBeNull();
    });

    it("the person who approved is checked again at the collect: access lost since then makes nothing", async () => {
      const lostVault = await start({ name: "a", runtime: "linux" });
      expect((await approve(lostVault, VAULT2)).status).toBe(200);
      denied.add(VAULT2);
      expect(refusal(await poll(lostVault)).code).toBe("access_denied");

      const suspended = await start({ name: "b", runtime: "linux" });
      expect((await approve(suspended, VAULT)).status).toBe(200);
      await db.organizationMember.updateMany({
        where: { organizationId: ORG, userId: USER },
        data: { status: "suspended" },
      });
      expect(refusal(await poll(suspended)).code).toBe("access_denied");

      expect(await everyAgent()).toBe(0);
      // Each is over for good, not left to be tried again.
      const rows = await db.agentSignup.findMany({
        where: { id: { in: [lostVault.id, suspended.id] } },
      });
      expect(rows.map((r) => r.status)).toEqual(["denied", "denied"]);
    });

    it("answers 503 and makes nothing when the server cannot hash", async () => {
      const signup = await start();
      pepper.on = false;
      const headers = fromAddress(freshAddress());
      expect(
        (
          await call(
            "POST",
            "/agent-signups",
            { runtime: "linux" },
            { headers },
          )
        ).status,
      ).toBe(503);
      expect((await approve(signup, VAULT)).status).toBe(503);
      expect((await poll(signup)).status).toBe(503);
      expect(await everyAgent()).toBe(0);
    });
  });

  describe("who may call what", () => {
    it("the two answers that show a secret are never kept by a cache", async () => {
      const started = await call(
        "POST",
        "/agent-signups",
        { runtime: "linux" },
        { headers: fromAddress(freshAddress()) },
      );
      expect(started.status).toBe(201);
      expect(started.cacheControl).toBe("no-store");
      const signup = {
        id: text(bodyOf(started), "id"),
        userCode: text(bodyOf(started), "userCode"),
        pollToken: text(bodyOf(started), "pollToken"),
      };
      expect((await approve(signup, VAULT)).status).toBe(200);
      const collected = await poll(signup);
      expect(collected.status).toBe(200);
      expect(collected.cacheControl).toBe("no-store");
    });

    it("the three calls of a person take a session only: no credential is 401, a managing key 403", async () => {
      const signup = await start();
      const made = credentials.makeCredential("key");
      await db.managingKey.create({
        data: {
          organizationId: ORG,
          userId: USER,
          tokenId: made.tokenId,
          secretHash: made.secretHash,
          name: "manage",
          permissions: ["manage"],
          createdVia: "dashboard",
        },
      });
      const calls: [string, Record<string, unknown>][] = [
        ["/agent-signups/verify", { userCode: signup.userCode }],
        [
          `/agent-signups/${signup.id}/approve`,
          { userCode: signup.userCode, vaultId: VAULT },
        ],
        [`/agent-signups/${signup.id}/deny`, { userCode: signup.userCode }],
      ];
      for (const [path, body] of calls) {
        expect({
          path,
          status: (await call("POST", path, body)).status,
        }).toEqual({ path, status: 401 });
        expect({
          path,
          status: (await call("POST", path, body, { bearer: made.token }))
            .status,
        }).toEqual({ path, status: 403 });
      }
      expect(
        (await db.agentSignup.findUnique({ where: { id: signup.id } }))?.status,
      ).toBe("pending");
      expect(await personRow(USER)).toBeNull();
    });

    it("a browser's call from a page that is not this deployment's own is refused, and counts nothing", async () => {
      const signup = await start();
      const foreign = {
        user: USER,
        headers: { origin: "https://evil.example" },
      };
      expect(refusal(await verify(signup.userCode, foreign))).toEqual({
        status: 403,
        code: "forbidden",
      });
      expect((await verify(wrongCode(0), foreign)).status).toBe(403);
      expect((await approve(signup, VAULT, foreign)).status).toBe(403);
      expect((await deny(signup, foreign)).status).toBe(403);
      expect(
        (await db.agentSignup.findUnique({ where: { id: signup.id } }))?.status,
      ).toBe("pending");
      expect(await personRow(USER)).toBeNull();

      // The deployment's own page passes.
      const { appOrigin } = await import("../public-origins.js");
      const own = { user: USER, headers: { origin: appOrigin() } };
      expect((await verify(signup.userCode, own)).status).toBe(200);
      expect((await approve(signup, VAULT, own)).status).toBe(200);
    });

    it("a body that is not sent as JSON is refused, so a plain cross-site form cannot approve", async () => {
      const signup = await start();
      const res = await app.request(`/v2/agent-signups/${signup.id}/approve`, {
        method: "POST",
        headers: {
          authorization: `Bearer s-${USER}`,
          "x-organization-id": ORG,
          "content-type": "text/plain",
        },
        body: JSON.stringify({ userCode: signup.userCode, vaultId: VAULT }),
      });
      expect(res.status).toBe(400);
      expect(
        (await db.agentSignup.findUnique({ where: { id: signup.id } }))?.status,
      ).toBe("pending");
    });

    // A live agent credential on a person's route is 403 person_required.
    describe("the agent a sign-up made is refused by every owner route group", () => {
      const groups: [string, [string, string, unknown?][]][] = [
        [
          "agents",
          [
            ["GET", "/agents"],
            ["POST", "/agents", { vaultId: VAULT }],
            ["GET", "/agents/{agent}"],
          ],
        ],
        [
          "vaults",
          [
            ["GET", "/vaults"],
            ["POST", "/vaults", { name: "mine" }],
            ["GET", `/vaults/${VAULT}`],
            ["PATCH", `/vaults/${VAULT}`, { name: "renamed" }],
            ["DELETE", `/vaults/${VAULT}`],
          ],
        ],
        [
          "items",
          [
            ["GET", `/vaults/${VAULT}/items`],
            ["POST", `/vaults/${VAULT}/items`, { name: "x" }],
            ["GET", "/items/any"],
            ["PATCH", "/items/any", { name: "x" }],
            ["DELETE", "/items/any"],
            ["GET", "/items/any/permissions"],
            ["PUT", "/items/any/permissions", {}],
          ],
        ],
        [
          "connect tokens",
          [
            ["GET", `/vaults/${VAULT}/connect-token`],
            ["POST", `/vaults/${VAULT}/connect-token`],
            ["DELETE", `/vaults/${VAULT}/connect-token`],
          ],
        ],
        [
          "keys",
          [
            ["GET", "/keys"],
            ["POST", "/keys", { name: "k" }],
            ["GET", "/keys/any"],
            ["DELETE", "/keys/any"],
            ["POST", "/session/confirmation", {}],
          ],
        ],
        ["me", [["GET", "/me"]]],
        [
          "agent sign-ups, the person's calls",
          [
            ["POST", "/agent-signups/verify", { userCode: "BBBB-BBBB" }],
            [
              "POST",
              "/agent-signups/any/approve",
              { userCode: "BBBB-BBBB", vaultId: VAULT },
            ],
            ["POST", "/agent-signups/any/deny", { userCode: "BBBB-BBBB" }],
          ],
        ],
        [
          "the /v1 calls for a person",
          [
            ["GET", "/v1/agents/{agent}"],
            ["GET", "/v1/user"],
            ["GET", "/v1/secrets"],
          ],
        ],
      ];

      it.each(groups)("%s", async (_group, routes) => {
        const { agent } = await connect();
        const credential = text(agent, "credential");
        const before = {
          agents: await everyAgent(),
          vaults: await db.workspace.count({ where: { organizationId: ORG } }),
          keys: await db.managingKey.count({ where: { organizationId: ORG } }),
          tokens: await db.connectToken.count({
            where: { organizationId: ORG },
          }),
        };
        for (const [method, path, body] of routes) {
          const res = await call(
            method,
            path.replace("{agent}", text(agent, "id")),
            body,
            {
              bearer: credential,
              headers: {
                "x-workspace-id": VAULT,
                "x-organization-id": ORG,
              },
            },
          );
          expect({ method, path, status: res.status }).toEqual({
            method,
            path,
            status: 403,
          });
        }
        expect({
          agents: await everyAgent(),
          vaults: await db.workspace.count({ where: { organizationId: ORG } }),
          keys: await db.managingKey.count({ where: { organizationId: ORG } }),
          tokens: await db.connectToken.count({
            where: { organizationId: ORG },
          }),
        }).toEqual(before);
      });
    });
  });

  describe("the limit on new sign-ups", () => {
    it("10 an hour from one address, then 429 with Retry-After, and another address is not held back", async () => {
      const address = freshAddress();
      const headers = fromAddress(address);
      for (let n = 0; n < 10; n += 1)
        await start({ runtime: "linux" }, address);
      const eleventh = await call(
        "POST",
        "/agent-signups",
        { runtime: "linux" },
        { headers },
      );
      expect(refusal(eleventh)).toEqual({ status: 429, code: "rate_limited" });
      const wait = Number(eleventh.retryAfter);
      expect(wait).toBeGreaterThan(59 * 60);
      expect(wait).toBeLessThanOrEqual(60 * 60);
      expect(await db.agentSignup.count()).toBe(10);

      await start({ runtime: "linux" }, freshAddress());
      expect(await db.agentSignup.count()).toBe(11);

      // The table holds a keyed hash, never the address.
      const rows = await db.signupThrottle.findMany();
      expect(JSON.stringify(rows)).not.toContain(address);
      expect(rows.filter((r) => r.key.startsWith("address:"))).toHaveLength(2);

      // An hour on, the address may start again.
      await db.signupThrottle.updateMany({
        where: { count: 10 },
        data: { windowStart: new Date(Date.now() - 61 * MINUTE) },
      });
      await start({ runtime: "linux" }, address);
    });

    it("11 creates at once from one address: exactly 10 are made", async () => {
      const headers = fromAddress(freshAddress());
      const answers = await Promise.all(
        Array.from({ length: 11 }, () =>
          call("POST", "/agent-signups", { runtime: "linux" }, { headers }),
        ),
      );
      expect(answers.filter((a) => a.status === 201)).toHaveLength(10);
      expect(answers.filter((a) => a.status === 429)).toHaveLength(1);
      expect(await db.agentSignup.count()).toBe(10);
    });

    it("a forwarded-for the caller makes up moves no one out of the limit", async () => {
      const address = freshAddress();
      for (let n = 0; n < 10; n += 1)
        await start({ runtime: "linux" }, address);
      // The 11th from the same caller, each time claiming another address.
      for (const claimed of ["198.51.100.1", "198.51.100.2, 10.0.0.1"]) {
        const res = await call(
          "POST",
          "/agent-signups",
          { runtime: "linux" },
          { headers: { ...fromAddress(address), "x-forwarded-for": claimed } },
        );
        expect(refusal(res), claimed).toEqual({
          status: 429,
          code: "rate_limited",
        });
      }
      expect(await db.agentSignup.count()).toBe(10);
    });
  });

  describe("the build's throttle", () => {
    const held: string[] = [];
    const setThrottle = async (refuse: boolean | null) => {
      const { initSignupThrottle } =
        await import("../../providers/signup-throttle.js");
      if (refuse === null) {
        initSignupThrottle(null);
        return;
      }
      initSignupThrottle(async (c, next) => {
        held.push(`${c.req.method} ${c.req.path}`);
        if (refuse) {
          return c.json({ error: { code: "rate_limited" } }, 429);
        }
        await next();
      });
    };

    it("holds the start and the collect, before either writes, and not a person's calls", async () => {
      const signup = await start();
      held.length = 0;
      await setThrottle(true);
      try {
        const started = await call(
          "POST",
          "/agent-signups",
          { runtime: "linux" },
          { headers: fromAddress(freshAddress()) },
        );
        expect(started.status).toBe(429);
        expect((await poll(signup)).status).toBe(429);
        // Nothing written: the one sign-up from before, its one address.
        expect(await db.agentSignup.count()).toBe(1);
        expect(await db.signupThrottle.count()).toBe(1);
        // A person's call is not the throttle's.
        expect((await verify(signup.userCode)).status).toBe(200);
        expect(held).toEqual([
          "POST /v2/agent-signups",
          `POST /v2/agent-signups/${signup.id}/token`,
        ]);
      } finally {
        await setThrottle(null);
      }
    });
  });

  describe("the clean-up", () => {
    it("deletes the sign-ups whose time is over, in any state, and leaves the live ones and the agents", async () => {
      const live = await start();
      const pending = await start();
      const deniedOne = await start();
      expect((await deny(deniedOne)).status).toBe(200);
      const { signup: used, agent } = await connect();
      await db.agentSignup.updateMany({
        where: { id: { in: [pending.id, deniedOne.id, used.id] } },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      // A counter an hour old, and one whose lock still runs.
      await db.signupThrottle.createMany({
        data: [
          {
            key: "address:stale",
            windowStart: new Date(Date.now() - 61 * MINUTE),
            count: 3,
          },
          {
            key: "person:locked",
            windowStart: new Date(Date.now() - 61 * MINUTE),
            count: 5,
            lockedUntil: new Date(Date.now() + MINUTE),
          },
        ],
      });

      expect(await signups.deleteExpiredSignups()).toBe(3);
      expect(
        (await db.agentSignup.findMany({ select: { id: true } })).map(
          (r) => r.id,
        ),
      ).toEqual([live.id]);
      expect(await db.agent.count({ where: { id: text(agent, "id") } })).toBe(
        1,
      );
      const keys = (await db.signupThrottle.findMany()).map((r) => r.key);
      expect(keys).not.toContain("address:stale");
      expect(keys).toContain("person:locked");
      // A second run finds nothing.
      expect(await signups.deleteExpiredSignups()).toBe(0);
      // A poll for a deleted sign-up reads as an unknown one.
      expect((await poll(pending)).status).toBe(401);
    });
  });

  describe("the log", () => {
    it("no log line holds a credential, a poll token or a code, through the whole flow and its refusals", async () => {
      const signup = await start({ name: "quiet", runtime: "linux" });
      const lost = await start({ name: "lost", runtime: "linux" });
      await poll(signup);
      await poll(signup);
      await verify(wrongCode(0));
      await verify(signup.userCode);
      await approve({ id: signup.id, userCode: lost.userCode }, VAULT);
      await approve(signup, `${P}no-such-vault`);
      await deny(lost);
      await poll(lost);
      await call("POST", `/agent-signups/${signup.id}/token`, {
        pollToken: lost.pollToken,
      });
      expect((await approve(signup, VAULT)).status).toBe(200);
      await waitOutInterval(signup.id);
      const res = await poll(signup);
      expect(res.status).toBe(200);
      const credential = text(bodyOf(res), "credential");
      await waitOutInterval(signup.id);
      await poll(signup);
      await signups.deleteExpiredSignups();

      const everyLine = logLines.join("\n");
      // The flow is logged, by id.
      expect(everyLine).toContain(signup.id);
      expect(everyLine).toContain("agent sign-up collected");
      for (const secret of [
        credential,
        credential.split("_")[3] ?? credential,
        signup.pollToken,
        signup.pollToken.slice("oc_poll_".length),
        lost.pollToken,
        signup.userCode,
        signup.userCode.replace("-", ""),
        lost.userCode,
        lost.userCode.replace("-", ""),
        wrongCode(0),
      ]) {
        expect(everyLine).not.toContain(secret);
      }
      expect(everyLine).not.toContain("oc_agent_");
      expect(everyLine).not.toContain("oc_poll_");
    });
  });
});
