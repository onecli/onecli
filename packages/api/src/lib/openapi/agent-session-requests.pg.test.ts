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
import { useOwnPool } from "../../testing/pg-own-pool.js";
import {
  backendPid,
  proofDatabaseUrl,
  waitForBlockedBy,
} from "../../testing/pg-proof.js";

/**
 * `/v2/agent-session-requests` on REAL PostgreSQL, through the real HTTP
 * stack: an agent with no token asks for a session, a signed-in person
 * approves or denies, and the agent collects its session's token once.
 *
 * Another organization holds a vault and a service of its own in every
 * test, so each fence is proved against rows that exist.
 *
 * Time is moved by writing the row's own columns (`expiresAt`,
 * `lastPolledAt`, a counter's `lockedUntil`), never by waiting.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();
const P = "asreqproof-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const USER = `${P}user`;
const OTHER = `${P}other`;
const VAULT = `${P}v`;
const VAULT2 = `${P}v2`;
const GATEWAY = "http://gateway.asr.test";
/** Every flush asked of the gateway since the last clear, by what it names. */
const flushes = (): unknown[] =>
  vi
    .mocked(fetch)
    .mock.calls.filter(
      ([url]) => String(url) === `${GATEWAY}/internal/cache/invalidate`,
    )
    .map(([, init]) => JSON.parse(String(init?.body)));
const BARE_VAULT = `${P}bare`;
const OTHER_VAULT = `${P}ov`;
const KEY_A = `${P}key-a`;
const KEY_B = `${P}key-b`;
const VAULT2_KEY = `${P}v2-key`;
const OTHER_KEY = `${P}other-key`;
const SOURCE = `${P}source`;
const VAULT2_SOURCE = `${P}v2-source`;
const KEYS_ONLY_SOURCE = `${P}keys-only-source`;
const TOKEN_SHAPE = /^oc_agent_[a-z2-7]{12}_[0-9A-Za-z]{43}$/;
const CODE_SHAPE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const POLL_TOKEN_SHAPE = /^oc_poll_[0-9A-Za-z]{43}$/;
const MINUTE = 60_000;
/** Requests one address may start in an hour. Pinned here, not imported. */
const PER_HOUR = 60;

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
let release: () => Promise<void> = async () => {};
/**
 * Connections held at once, at most, by one case here: 1 (the case's own
 * transaction holding the lock) + 6 (the guesses parked on it, the widest
 * crossing) + 1 (the query that watches them). With less, the parked calls
 * can take every connection and the watching query waits behind them.
 */
const HELD_AT_ONCE = 1 + 6 + 1;
/** This file's pool: what is held at once, and one for the app's reads. */
const POOL = HELD_AT_ONCE + 1;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let credentials: typeof import("../credentials.js");
let requests: typeof import("../../services/agent-session-request-service.js");

const denied = new Set<string>();

/** The build's limit on live sessions, as a switch: a stand-in for the real one. */
const limit = { reached: false };

/**
 * Holds every caller of the vault check until `open` is called, and says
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

type Tx = import("@onecli/db").Prisma.TransactionClient;

/**
 * Runs the calls at once for real. `take` takes, in a transaction of the
 * test's own, the lock each call must take. The calls start, and the lock
 * is let go only when `waiting` of them are parked on it. So they cross by
 * construction, never by luck: with the lock taken out of the code, no
 * call comes to wait and this fails by the helper's own words.
 */
const crossedOn = async <T>(
  take: (tx: Tx) => Promise<unknown>,
  calls: (() => T | Promise<T>)[],
  waiting = calls.length,
): Promise<T[]> => {
  let running: Promise<T>[] = [];
  try {
    await db.$transaction(async (tx) => {
      await take(tx);
      const holder = await backendPid(tx);
      running = calls.map(async (start) => start());
      await waitForBlockedBy(db, holder, { count: waiting, timeoutMs: 2_000 });
    });
  } catch (error) {
    // The calls still end: nothing is left running into the next test.
    await Promise.allSettled(running);
    throw error;
  }
  return Promise.all(running);
};

/** Takes a person's lock for typed codes, as verify, approve and deny do first. */
const triesOf = (userId: string) => (tx: Tx) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-session-request-throttle:person:${userId}`}))`;

/** The error code of an answer's body. */
const codeIn = (body: string): string =>
  (JSON.parse(body) as { error: { code: string } }).error.code;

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

/** The first detail of a refusal: which field, and what is wrong with it. */
const firstIssue = (res: Answer): { field: unknown; issue: unknown } => {
  const error = bodyOf(res).error;
  const [first]: unknown[] =
    isRecord(error) && Array.isArray(error.details) ? error.details : [];
  if (!isRecord(first)) throw new Error("a refusal with no details");
  return { field: first.field, issue: first.issue };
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
  const res = await call("POST", "/agent-session-requests", body, {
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

const poll = (request: Pick<Started, "id" | "pollToken">) =>
  call("POST", `/agent-session-requests/${request.id}/token`, {
    pollToken: request.pollToken,
  });

/** Moves the last poll back, so the next one is not too soon. */
const waitOutInterval = (id: string) =>
  db.agentSessionRequest.update({
    where: { id },
    data: { lastPolledAt: new Date(Date.now() - 10 * MINUTE) },
  });

const verify = (userCode: string, options: CallOptions = { user: USER }) =>
  call("POST", "/agent-session-requests/verify", { userCode }, options);

/** Approves for every service of the vault, unless `choice` says more. */
const approve = (
  request: Pick<Started, "id" | "userCode">,
  vaultId: string,
  options: CallOptions = { user: USER },
  choice: Record<string, unknown> = {},
) =>
  call(
    "POST",
    `/agent-session-requests/${request.id}/approve`,
    { userCode: request.userCode, vaultId, services: "all", ...choice },
    options,
  );

const deny = (
  request: Pick<Started, "id" | "userCode">,
  options: CallOptions = { user: USER },
) =>
  call(
    "POST",
    `/agent-session-requests/${request.id}/deny`,
    { userCode: request.userCode },
    options,
  );

/** A code of the right shape that no request has. */
const wrongCode = (n: number) =>
  `BBBB-BBB${"BCDFGHJKLMNPQRSTVWXZ"[n % 20] ?? "B"}`;

const sessionsIn = (vault: string) =>
  db.agentSession.count({ where: { vaultId: vault } });

const everySession = () =>
  db.agentSession.count({
    where: { organizationId: { in: [ORG, OTHER_ORG] } },
  });

const statusOf = async (id: string) =>
  (await db.agentSessionRequest.findUnique({ where: { id } }))?.status;

/** What a session may use, by id. */
const servicesOf = async (sessionId: string): Promise<string[]> =>
  (
    await db.agentSessionAccess.findMany({
      where: { sessionId },
      select: { secretId: true, externalSourceId: true },
    })
  )
    .map((row) => row.secretId ?? row.externalSourceId ?? "")
    .sort((a, b) => a.localeCompare(b));

const personRow = (user: string) =>
  db.agentSessionRequestThrottle.findUnique({
    where: { key: `person:${user}` },
  });

describe.skipIf(!PROOF_URL)(
  "/v2/agent-session-requests (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.CREDENTIAL_PEPPER_SECRET =
        "pg-proof-credential-pepper-0123456789ab";
      // Signs list cursors. Built here: no key-shaped literal in the file.
      process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
      // The gateway's door for the api, so a flush after a write is seen.
      process.env.GATEWAY_INTERNAL_URL = GATEWAY;
      process.env.GATEWAY_INTERNAL_SECRET = "pg-proof-door".repeat(3);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}", { status: 200 })),
      );
      ({ db, release } = await useOwnPool(PROOF_URL ?? "", POOL));
      credentials = await import("../credentials.js");
      requests =
        await import("../../services/agent-session-request-service.js");
      const { createApiApp } = await import("../../app.js");
      const { initSessionEnforcer } =
        await import("../../providers/session-enforcer.js");
      initSessionEnforcer(async () => null);
      const { initResourceHooks } = await import("../../providers/index.js");
      const { ServiceError } = await import("../../services/errors.js");
      initResourceHooks({
        beforeStartAgentSession: async () => {
          if (limit.reached) {
            throw new ServiceError("FORBIDDEN", "Session limit reached.");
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
              canUseVault: async (userId, vault) => {
                if (gate.held) {
                  const held = gate.held;
                  gate.waiting += 1;
                  for (const watcher of gate.watchers) {
                    if (gate.waiting >= watcher.callers) watcher.resolve();
                  }
                  await held;
                }
                return (
                  !denied.has(vault.id) &&
                  (await memberOf(userId, vault.organizationId))
                );
              },
              anotherOwnerOf: async () => null,
              seesOrgRules: async () => false,
            },
            // A pass-through: the build's own throttle has its own test,
            // and its place is tested below.
            agentSessionRequestThrottle: async (_c, next) => next(),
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
      // Other suites write these two tables too
      // (services/agent-session-request-pool.pg.test.ts and
      // private/routes/v2/session-access-real-check.pg.test.ts among them),
      // and the counts below are of the whole table. That is safe only
      // because the pg project runs one file at a time (`singleFork` in
      // vitest.config.ts).
      await db.agentSessionRequest.deleteMany({});
      await db.agentSessionRequestThrottle.deleteMany({});
      await db.auditLog.deleteMany({ where: { organizationId: orgs } });
      await db.auditLog.deleteMany({
        where: { userId: { in: [USER, OTHER] } },
      });
      await db.managingKey.deleteMany({ where: { organizationId: orgs } });
      await db.agentSession.deleteMany({ where: { organizationId: orgs } });
      await db.vaultConnection.deleteMany({ where: { id: { startsWith: P } } });
      await db.secret.deleteMany({ where: { id: { startsWith: P } } });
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
      // A vault with no access record: it takes no sessions.
      await db.workspace.create({
        data: { id: BARE_VAULT, name: BARE_VAULT, organizationId: ORG },
      });
      for (const [id, workspaceId, organizationId] of [
        [KEY_A, VAULT, ORG],
        [KEY_B, VAULT, ORG],
        [VAULT2_KEY, VAULT2, ORG],
        [OTHER_KEY, OTHER_VAULT, OTHER_ORG],
      ] as const) {
        await db.secret.create({
          data: {
            id,
            name: id,
            type: "generic",
            encryptedValue: "stored-value-9d2c",
            hostPattern: `${id}.example.com`,
            scope: "workspace",
            workspaceId,
            organizationId,
          },
        });
      }
      for (const [id, workspaceId, provider] of [
        [SOURCE, VAULT, "bitwarden"],
        [VAULT2_SOURCE, VAULT2, "bitwarden"],
        // A source a session cannot list: it is read through keys only.
        [KEYS_ONLY_SOURCE, VAULT, "onepassword"],
      ] as const) {
        await db.vaultConnection.create({
          data: { id, workspaceId, provider, status: "paired" },
        });
      }
    });

    afterAll(async () => {
      // The fetch stand-in goes first: a clean that fails must not leave it
      // to the next file in the fork.
      vi.unstubAllGlobals();
      try {
        if (db) await clean();
        const { initResourceHooks } = await import("../../providers/index.js");
        initResourceHooks(null);
      } finally {
        await release();
      }
    });

    /** Starts, approves and collects. The agent's own answer. */
    const connect = async (
      vault = VAULT,
      name = "scout",
      choice: Record<string, unknown> = {},
    ) => {
      const request = await start({ name, runtime: "linux" });
      expect(
        (await approve(request, vault, { user: USER }, choice)).status,
      ).toBe(200);
      const res = await poll(request);
      expect(res.status).toBe(200);
      return { request, session: bodyOf(res), answer: res };
    };

    const auditRows = (resource: string) =>
      db.auditLog.findMany({
        where: { organizationId: ORG, resource },
        orderBy: { createdAt: "asc" },
      });

    describe("where the agent is told to send its calls", () => {
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it("http and the plain address by default", async () => {
        vi.stubEnv("ONECLI_AGENT_PROXY_ADDRESS", "gw.example.test:10255");
        const { session } = await connect();
        expect(session.gateway).toEqual({
          address: "gw.example.test:10255",
          scheme: "http",
        });
      });

      it("https and the TLS address when the deployment sends agents over TLS", async () => {
        vi.stubEnv("ONECLI_AGENT_PROXY_ADDRESS", "gw.example.test:10255");
        vi.stubEnv("ONECLI_AGENT_PROXY_SCHEME", "https");
        vi.stubEnv("ONECLI_AGENT_PROXY_TLS_ADDRESS", "gw.example.test:443");
        const { session } = await connect();
        expect(session.gateway).toEqual({
          address: "gw.example.test:443",
          scheme: "https",
        });
      });
    });

    describe("the whole flow", () => {
      it("start, look up, approve, collect: one session on the picked vault, its token shown once", async () => {
        const request = await start({
          name: "scout",
          runtime: "linux",
          kind: "claude",
        });
        expect(request.userCode).toMatch(CODE_SHAPE);
        expect(request.pollToken).toMatch(POLL_TOKEN_SHAPE);
        expect(request.interval).toBe(5);
        const { appOrigin } = await import("../public-origins.js");
        expect(request.verificationUrl).toBe(
          `${appOrigin()}/start-session?code=${request.userCode}`,
        );
        const life = new Date(request.expiresAt).getTime() - Date.now();
        expect(life).toBeGreaterThan(14 * MINUTE);
        expect(life).toBeLessThanOrEqual(15 * MINUTE);

        expect(refusal(await poll(request))).toEqual({
          status: 400,
          code: "authorization_pending",
        });

        // The person is shown who asks, and never the code or the poll token.
        const seen = await verify(request.userCode);
        expect(seen.status).toBe(200);
        expect(bodyOf(seen)).toEqual({
          id: request.id,
          name: "scout",
          runtime: "linux",
          kind: "claude",
          expiresAt: request.expiresAt,
        });

        vi.mocked(fetch).mockClear();
        const approved = await approve(
          request,
          VAULT,
          { user: USER },
          {
            services: [KEY_A],
          },
        );
        expect(approved.status).toBe(200);
        expect(approved.text).not.toContain(request.pollToken);
        // Nothing is started until the agent collects, so the gateway is
        // told nothing yet.
        expect(await everySession()).toBe(0);
        expect(flushes()).toEqual([]);

        await waitOutInterval(request.id);
        const collected = await poll(request);
        expect(collected.status).toBe(200);
        // The start is what the gateway hears of: once, for the vault.
        expect(flushes()).toEqual([{ workspaceIds: [VAULT] }]);
        const session = bodyOf(collected);
        expect(text(session, "token")).toMatch(TOKEN_SHAPE);
        expect(session).toMatchObject({
          name: "scout",
          vaultId: VAULT,
          vault: { id: VAULT, name: VAULT },
          kind: "claude",
          runtime: "linux",
          status: "live",
          startedBy: { via: "request", keyName: null, yourKey: null },
          services: [{ id: KEY_A, kind: "api_key", name: KEY_A, app: null }],
          serviceCount: 1,
        });
        // Where its calls go: this deployment's proxy, over http here.
        const { agentProxyAddress } = await import("../public-origins.js");
        expect(session.gateway).toEqual({
          address: agentProxyAddress(),
          scheme: "http",
        });
        expect(await sessionsIn(VAULT)).toBe(1);
        const row = await db.agentSession.findUniqueOrThrow({
          where: { id: text(session, "id") },
        });
        expect(row).toMatchObject({
          organizationId: ORG,
          startedVia: "request",
          startedByUserId: USER,
          startedByKeyId: null,
        });
        // The token works as a session's token.
        const { authenticateAgentSession } =
          await import("../../services/agent-session-auth.js");
        expect(
          await authenticateAgentSession(text(session, "token")),
        ).toMatchObject({ sessionId: row.id, vaultId: VAULT });
        expect(
          await db.agentSessionRequest.findUnique({
            where: { id: request.id },
          }),
        ).toMatchObject({ status: "used", sessionId: row.id });
      });

      it("the session ends when the person said, counted from the approval", async () => {
        const hour = await connect(VAULT, "hour");
        const day = await connect(VAULT, "day", { expiresIn: 24 * 3600 });
        const at = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString();
        const dated = await connect(VAULT, "dated", { expiresAt: at });
        const open = await connect(VAULT, "open", { noExpiry: true });
        const ahead = (session: Record<string, unknown>) =>
          new Date(text(session, "expiresAt")).getTime() - Date.now();
        // None said: one hour.
        expect(ahead(hour.session)).toBeGreaterThan(59 * MINUTE);
        expect(ahead(hour.session)).toBeLessThanOrEqual(60 * MINUTE);
        expect(ahead(day.session)).toBeGreaterThan(24 * 60 * MINUTE - MINUTE);
        expect(ahead(day.session)).toBeLessThanOrEqual(24 * 60 * MINUTE);
        expect(dated.session.expiresAt).toBe(at);
        expect(open.session.expiresAt).toBeNull();
      });

      it("an approval that gives a source a session cannot list is refused, and the request still waits", async () => {
        const request = await start();
        const refused = await approve(
          request,
          VAULT,
          { user: USER },
          { services: [KEY_B], sourceIds: [SOURCE, KEYS_ONLY_SOURCE] },
        );
        expect(refused.status).toBe(422);
        const message =
          "1Password is used through keys that point at it, so an agent session cannot list it.";
        expect(
          (JSON.parse(refused.text) as { error: Record<string, unknown> })
            .error,
        ).toMatchObject({
          code: "validation_failed",
          message,
          details: [
            { field: "sources", issue: "source_not_listable", message },
          ],
        });
        const row = await db.agentSessionRequest.findUniqueOrThrow({
          where: { id: request.id },
          select: { status: true, sourceIds: true, sessionId: true },
        });
        expect(row).toEqual({
          status: "pending",
          sourceIds: [],
          sessionId: null,
        });
        // The same request, with that source left out, is approved.
        expect(
          (
            await approve(
              request,
              VAULT,
              { user: USER },
              { services: [KEY_B], sourceIds: [SOURCE] },
            )
          ).status,
        ).toBe(200);
      });

      it("the session gets the services and sources the person chose, and no other", async () => {
        const chosen = await connect(VAULT, "chosen", {
          services: [KEY_B],
          sourceIds: [SOURCE],
        });
        expect(await servicesOf(text(chosen.session, "id"))).toEqual(
          [KEY_B, SOURCE].sort((a, b) => a.localeCompare(b)),
        );
        const none = await connect(VAULT, "none", { services: [] });
        expect(await servicesOf(text(none.session, "id"))).toEqual([]);
      });

      it('"all" is every service the vault has at the approval, never a source, and nothing added later', async () => {
        const request = await start();
        expect((await approve(request, VAULT)).status).toBe(200);
        await db.secret.create({
          data: {
            id: `${P}late-key`,
            name: "late",
            type: "generic",
            encryptedValue: "stored-value-9d2c",
            hostPattern: "late.example.com",
            scope: "workspace",
            workspaceId: VAULT,
            organizationId: ORG,
          },
        });
        const collected = await poll(request);
        expect(collected.status).toBe(200);
        expect(await servicesOf(text(bodyOf(collected), "id"))).toEqual([
          KEY_A,
          KEY_B,
        ]);
      });

      it("the person's name for the session wins over the agent's, and with neither the server picks one", async () => {
        const renamed = await connect(VAULT, "scout", { name: "release bot" });
        expect(renamed.session.name).toBe("release bot");
        const kept = await connect(VAULT, "scout");
        expect(kept.session.name).toBe("scout");
        const request = await start({ kind: "codex" });
        expect(bodyOf(await verify(request.userCode))).toMatchObject({
          name: null,
          runtime: null,
          kind: "codex",
        });
        expect((await approve(request, VAULT)).status).toBe(200);
        const picked = bodyOf(await poll(request));
        expect(text(picked, "name")).toMatch(/^codex-[0-9a-f]{4}$/);
      });

      it("each step is audited by the person, with ids and never a secret", async () => {
        const { request, session } = await connect();
        const lost = await start({ name: "lost" });
        expect((await deny(lost)).status).toBe(200);
        const answers = await auditRows("agent-session-request");
        expect(answers.map((row) => row.metadata)).toMatchObject([
          { requestId: request.id, decision: "approve", vaultId: VAULT },
          { requestId: lost.id, decision: "deny" },
        ]);
        expect(answers[0]).toMatchObject({ userId: USER, workspaceId: VAULT });
        const started = await auditRows("agent-session");
        expect(started).toHaveLength(1);
        expect(started[0]).toMatchObject({
          action: "create",
          userId: USER,
          workspaceId: VAULT,
        });
        expect(started[0]?.metadata).toMatchObject({
          sessionId: text(session, "id"),
          via: "request",
          requestId: request.id,
        });
        const everyRow = JSON.stringify([answers, started]);
        const token = text(session, "token");
        for (const secret of [
          token,
          token.split("_")[3] ?? token,
          request.pollToken,
          request.userCode,
          request.userCode.replace("-", ""),
          lost.userCode,
          lost.pollToken,
        ]) {
          expect(everyRow).not.toContain(secret);
        }
      });

      it("the code is read with or without its dash, in any case, with spaces", async () => {
        const request = await start();
        const bare = request.userCode.replace("-", "");
        for (const typed of [
          bare,
          bare.toLowerCase(),
          ` ${request.userCode.toLowerCase()} `,
          `${bare.slice(0, 4)} ${bare.slice(4)}`,
        ]) {
          expect({ typed, status: (await verify(typed)).status }).toEqual({
            typed,
            status: 200,
          });
        }
      });
    });

    describe("deny, expiry, used once", () => {
      it("a denied request starts nothing, and the agent hears access_denied", async () => {
        const request = await start();
        const res = await deny(request);
        expect(res.status).toBe(200);
        const told = await poll(request);
        expect(refusal(told)).toEqual({ status: 400, code: "access_denied" });
        // A real no says so, and carries no reason to act on.
        expect(messageOf(told)).toBe(
          "Your person said no. Start a new request only if they ask you to.",
        );
        expect(bodyOf(told).error).toMatchObject({ details: [] });
        // The code is spent.
        expect((await verify(request.userCode)).status).toBe(404);
        expect((await approve(request, VAULT)).status).toBe(404);
        expect(await everySession()).toBe(0);
      });

      it("an expired request answers expired_token, and its code is no longer live", async () => {
        const request = await start();
        await db.agentSessionRequest.update({
          where: { id: request.id },
          data: { expiresAt: new Date(Date.now() - 1000) },
        });
        expect(refusal(await poll(request))).toEqual({
          status: 400,
          code: "expired_token",
        });
        expect((await verify(request.userCode)).status).toBe(404);
        expect((await approve(request, VAULT)).status).toBe(404);
        expect(await everySession()).toBe(0);
      });

      it("a request approved and never collected in time starts nothing", async () => {
        const request = await start();
        expect((await approve(request, VAULT)).status).toBe(200);
        await db.agentSessionRequest.update({
          where: { id: request.id },
          data: { expiresAt: new Date(Date.now() - 1000) },
        });
        expect(refusal(await poll(request)).code).toBe("expired_token");
        expect(await everySession()).toBe(0);
      });

      it("is used once: a second poll, approval or denial after the collect gives nothing more", async () => {
        const { request, session } = await connect();
        await waitOutInterval(request.id);
        const again = await poll(request);
        expect(refusal(again)).toEqual({ status: 400, code: "expired_token" });
        expect(again.text).not.toContain("oc_agent_");
        expect(again.text).not.toContain(text(session, "token"));
        expect((await approve(request, VAULT2)).status).toBe(404);
        expect((await deny(request)).status).toBe(404);
        expect(await everySession()).toBe(1);
        expect(await statusOf(request.id)).toBe("used");
      });

      it("a second approval of one request is refused, and the first choice stands", async () => {
        const request = await start();
        expect(
          (await approve(request, VAULT, { user: USER }, { services: [KEY_A] }))
            .status,
        ).toBe(200);
        expect((await approve(request, VAULT2)).status).toBe(404);
        expect((await deny(request)).status).toBe(404);
        const session = bodyOf(await poll(request));
        expect(session.vaultId).toBe(VAULT);
        expect(await servicesOf(text(session, "id"))).toEqual([KEY_A]);
      });

      it("an approval and a denial at once decide it once", async () => {
        const request = await start();
        // Both are held on the person's own lock for tries, then let go.
        const answers = await crossedOn(triesOf(USER), [
          () => approve(request, VAULT),
          () => deny(request),
        ]);
        expect(answers.map((a) => a.status).sort()).toEqual([200, 404]);
        expect(["approved", "denied"]).toContain(await statusOf(request.id));
      });

      // One of the two is too soon whatever the collect does, so this
      // alone does not prove the collect's lock: the next test does.
      it("two polls at once after the approval start one session and show one token", async () => {
        const request = await start();
        expect((await approve(request, VAULT)).status).toBe(200);
        const answers = await Promise.all([poll(request), poll(request)]);
        expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
        expect(
          answers.filter((a) => a.text.includes("oc_agent_")),
        ).toHaveLength(1);
        expect(await everySession()).toBe(1);
      });

      it("two collects that both get past the interval start one session", async () => {
        // No name: a second start would not be stopped by the name rule.
        const request = await start({ runtime: "linux" });
        expect((await approve(request, VAULT)).status).toBe(200);
        const now = Date.now();
        // Each poll is held where the collect asks whether the approver can
        // still use the vault, already past the interval check. The second
        // starts once the first is held, 10 seconds later on the clock, so
        // it is not too soon either.
        const held = closeGate();
        const first = requests.pollSessionRequest(
          request.id,
          request.pollToken,
          new Date(now),
        );
        await held.whenWaiting(1);
        const second = requests.pollSessionRequest(
          request.id,
          request.pollToken,
          new Date(now + 10_000),
        );
        await held.whenWaiting(2);
        held.open();
        const results = await Promise.all([first, second]);
        expect(results.map((r) => r.kind).sort()).toEqual([
          "expired",
          "session",
        ]);
        expect(await everySession()).toBe(1);
      });
    });

    describe("the poll token", () => {
      it("is needed: no token, a wrong one, another request's, or an unknown id gives nothing", async () => {
        const request = await start();
        const other = await start();
        expect((await approve(request, VAULT)).status).toBe(200);
        const path = `/agent-session-requests/${request.id}/token`;
        expect((await call("POST", path, {})).status).toBe(422);
        for (const pollToken of [
          "oc_poll_wrong",
          other.pollToken,
          request.userCode,
          request.id,
        ]) {
          expect(refusal(await call("POST", path, { pollToken }))).toEqual({
            status: 401,
            code: "unauthenticated",
          });
        }
        expect(
          refusal(
            await call("POST", `/agent-session-requests/${P}nothing/token`, {
              pollToken: request.pollToken,
            }),
          ),
        ).toEqual({ status: 401, code: "unauthenticated" });
        // The person's sign-in is no poll token either.
        expect(
          (await call("POST", path, { pollToken: "x" }, { user: USER })).status,
        ).toBe(401);
        expect(await everySession()).toBe(0);
        expect(await statusOf(request.id)).toBe("approved");
      });

      it("neither the code nor the poll token is stored: the row holds a keyed hash of each", async () => {
        const request = await start();
        const row = await db.agentSessionRequest.findUniqueOrThrow({
          where: { id: request.id },
        });
        const stored = JSON.stringify(row);
        expect(stored).not.toContain(request.pollToken);
        expect(stored).not.toContain(
          request.pollToken.slice("oc_poll_".length),
        );
        expect(stored).not.toContain(request.userCode);
        expect(stored).not.toContain(request.userCode.replace("-", ""));
        expect(row.pollTokenHash).toMatch(/^[0-9a-f]{64}$/);
        expect(row.userCodeHash).toMatch(/^[0-9a-f]{64}$/);
        expect(row.organizationId).toBeNull();
        expect(row.vaultId).toBeNull();
      });

      it("no token is stored at the approval: the row holds ids and a time", async () => {
        const request = await start();
        expect(
          (
            await approve(
              request,
              VAULT,
              { user: USER },
              {
                services: [KEY_A],
                sourceIds: [SOURCE],
              },
            )
          ).status,
        ).toBe(200);
        const row = await db.agentSessionRequest.findUniqueOrThrow({
          where: { id: request.id },
        });
        expect(row).toMatchObject({
          status: "approved",
          organizationId: ORG,
          vaultId: VAULT,
          serviceIds: [KEY_A],
          sourceIds: [SOURCE],
          sessionId: null,
        });
        expect(JSON.stringify(row)).not.toContain("oc_agent_");
        expect(await everySession()).toBe(0);
      });

      it("the start takes no credential and no Idempotency-Key, and refuses an unknown field or a label that is not one", async () => {
        const headers = fromAddress(freshAddress());
        const plain = await call(
          "POST",
          "/agent-session-requests",
          {},
          {
            headers,
          },
        );
        expect(plain.status).toBe(201);
        for (const body of [
          { runtime: "linux", vaultId: VAULT },
          { runtime: "linux", services: "all" },
          { runtime: "Not A Label" },
          { kind: "x".repeat(33) },
          { name: "" },
          { name: "n".repeat(65) },
        ]) {
          const res = await call("POST", "/agent-session-requests", body, {
            headers,
          });
          expect({ body, status: res.status }).toEqual({ body, status: 422 });
        }
        expect(await db.agentSessionRequest.count()).toBe(1);
      });

      it("a name that reads as something it is not is refused: line breaks, direction overrides, zero-width and other invisible characters", async () => {
        const headers = fromAddress(freshAddress());
        // What the person would read on the approve page is not what was sent.
        const disguised = [
          "OneCLI Security\nApproved by your admin",
          "build\rOneCLI",
          "tab\there",
          "evil\u202Egnp.exe",
          "left\u2066isolate\u2069",
          "zero\u200Bwidth",
          "mark\u200Fhere",
          "line\u2028separator",
          "para\u2029graph",
          "soft\u00ADhyphen",
          "word\u2060joiner",
          "bom\uFEFFname",
          "arabic\u061Cmark",
          "c1\u0085next",
        ];
        for (const name of disguised) {
          const res = await call(
            "POST",
            "/agent-session-requests",
            { name },
            { headers },
          );
          expect({ name, status: res.status }).toEqual({ name, status: 422 });
        }
        expect(await db.agentSessionRequest.count()).toBe(0);
        // The person's own name for the session follows the same rule.
        const request = await start();
        const res = await approve(
          request,
          VAULT,
          { user: USER },
          {
            name: "mine\u202Eelse",
          },
        );
        expect(res.status).toBe(422);
        // Plain words in any script pass, spaces and marks of writing included.
        for (const name of [
          "Dana's laptop (work)",
          "בוט בדיקות",
          "调试 机器人",
          "café ☕ bot",
        ]) {
          const ok = await call(
            "POST",
            "/agent-session-requests",
            { name },
            { headers: fromAddress(freshAddress()) },
          );
          expect({ name, status: ok.status }).toEqual({ name, status: 201 });
        }
      });
    });

    describe("slow_down", () => {
      it("a poll that comes too soon is slow_down, and each one adds 5 seconds", async () => {
        const request = await start();
        expect(refusal(await poll(request)).code).toBe("authorization_pending");

        const hasty = await poll(request);
        expect(refusal(hasty)).toEqual({ status: 400, code: "slow_down" });
        expect(hasty.retryAfter).toBe("10");
        const hastier = await poll(request);
        expect(refusal(hastier).code).toBe("slow_down");
        expect(hastier.retryAfter).toBe("15");
        expect(
          (
            await db.agentSessionRequest.findUnique({
              where: { id: request.id },
            })
          )?.pollIntervalSeconds,
        ).toBe(15);

        // 12 seconds on is still too soon for an interval of 15.
        await db.agentSessionRequest.update({
          where: { id: request.id },
          data: { lastPolledAt: new Date(Date.now() - 12_000) },
        });
        expect(refusal(await poll(request)).code).toBe("slow_down");
        // 21 seconds on is not, for the interval of 20 it has now.
        await db.agentSessionRequest.update({
          where: { id: request.id },
          data: { lastPolledAt: new Date(Date.now() - 21_000) },
        });
        expect(refusal(await poll(request)).code).toBe("authorization_pending");
      });

      it("a hasty poll never collects: the token waits for a poll in time", async () => {
        const request = await start();
        expect(refusal(await poll(request)).code).toBe("authorization_pending");
        expect((await approve(request, VAULT)).status).toBe(200);
        const hasty = await poll(request);
        expect(refusal(hasty).code).toBe("slow_down");
        expect(hasty.text).not.toContain("oc_agent_");
        expect(await everySession()).toBe(0);
        await waitOutInterval(request.id);
        expect((await poll(request)).status).toBe(200);
      });
    });

    describe("wrong codes", () => {
      it("6 wrong codes give the lock: 5 are counted, then the field is locked for 15 minutes, even for the right code", async () => {
        const request = await start();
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
        expect((await verify(request.userCode)).status).toBe(429);
        expect((await approve(request, VAULT)).status).toBe(429);
        expect((await deny(request)).status).toBe(429);
        expect(await statusOf(request.id)).toBe("pending");
        expect(await personRow(USER)).toMatchObject({ count: 5 });

        // Another person is not locked by this one's guesses.
        expect(
          (await verify(request.userCode, { user: OTHER, org: OTHER_ORG }))
            .status,
        ).toBe(200);

        // Once the lock is over, the code works and the count starts again.
        await db.agentSessionRequestThrottle.update({
          where: { key: `person:${USER}` },
          data: { lockedUntil: new Date(Date.now() - 1000) },
        });
        expect((await verify(request.userCode)).status).toBe(200);
        expect((await verify(wrongCode(6))).status).toBe(404);
        expect(await personRow(USER)).toMatchObject({
          count: 1,
          lockedUntil: null,
        });
      });

      it("6 guesses sent at once: exactly 5 are counted before the lock", async () => {
        // Held on the person's lock for tries until at least two wait on
        // it: two parked there is already a crossing. The file's pool has
        // room for all six and the query that watches them.
        const answers = await crossedOn(
          triesOf(USER),
          [0, 1, 2, 3, 4, 5].map((n) => () => verify(wrongCode(n))),
          2,
        );
        const statuses = answers.map((a) => a.status).sort();
        expect(statuses).toEqual([404, 404, 404, 404, 404, 429]);
        const row = await personRow(USER);
        expect(row?.count).toBe(5);
        expect(row?.lockedUntil?.getTime()).toBeGreaterThan(Date.now());
      });

      it("a wrong code counts on all three calls, and so does a right code sent for another request", async () => {
        const request = await start();
        const other = await start();
        expect((await verify(wrongCode(0))).status).toBe(404);
        expect(
          (await approve({ id: request.id, userCode: wrongCode(1) }, VAULT))
            .status,
        ).toBe(404);
        expect(
          (await deny({ id: request.id, userCode: wrongCode(2) })).status,
        ).toBe(404);
        // The other request's code, on this request's path.
        expect(
          (await approve({ id: request.id, userCode: other.userCode }, VAULT))
            .status,
        ).toBe(404);
        expect((await verify("not a code")).status).toBe(404);
        expect(await personRow(USER)).toMatchObject({ count: 5 });
        expect((await verify(request.userCode)).status).toBe(429);
        const rows = await db.agentSessionRequest.findMany({
          where: { id: { in: [request.id, other.id] } },
        });
        expect(rows.map((r) => r.status)).toEqual(["pending", "pending"]);
      });

      it("wrong codes older than 15 minutes are forgotten", async () => {
        for (let n = 0; n < 4; n += 1) {
          expect((await verify(wrongCode(n))).status).toBe(404);
        }
        await db.agentSessionRequestThrottle.update({
          where: { key: `person:${USER}` },
          data: { windowStart: new Date(Date.now() - 16 * MINUTE) },
        });
        expect((await verify(wrongCode(4))).status).toBe(404);
        expect(await personRow(USER)).toMatchObject({
          count: 1,
          lockedUntil: null,
        });
      });

      it("a right code refused for what was chosen is not a wrong try", async () => {
        const request = await start();
        denied.add(VAULT2);
        for (let n = 0; n < 3; n += 1) {
          expect((await approve(request, VAULT2)).status).toBe(404);
          expect(
            (
              await approve(
                request,
                VAULT,
                { user: USER },
                {
                  services: [VAULT2_KEY],
                },
              )
            ).status,
          ).toBe(404);
        }
        expect(await personRow(USER)).toBeNull();
        expect((await approve(request, VAULT)).status).toBe(200);
      });
    });

    describe("what the person may choose", () => {
      it("a code typed in another organization starts the session in that person's vault", async () => {
        const request = await start();
        const other = { user: OTHER, org: OTHER_ORG };
        // Their own vault, and never this organization's.
        expect((await approve(request, VAULT, other)).status).toBe(404);
        expect((await approve(request, OTHER_VAULT, other)).status).toBe(200);
        const session = bodyOf(await poll(request));
        expect(session.vaultId).toBe(OTHER_VAULT);
        expect(await servicesOf(text(session, "id"))).toEqual([OTHER_KEY]);
        expect(await sessionsIn(VAULT)).toBe(0);
        expect(
          await db.agentSession.findUnique({
            where: { id: text(session, "id") },
            select: { organizationId: true, startedByUserId: true },
          }),
        ).toEqual({ organizationId: OTHER_ORG, startedByUserId: OTHER });
      });

      it("a vault the person cannot use answers 404, as one that does not exist, and the request stays open", async () => {
        const request = await start();
        denied.add(VAULT2);
        const answers = [
          await approve(request, VAULT2),
          await approve(request, OTHER_VAULT),
          await approve(request, `${P}no-such-vault`),
        ];
        expect(answers.map(refusal)).toEqual(
          answers.map(() => ({ status: 404, code: "not_found" })),
        );
        expect(new Set(answers.map(messageOf)).size).toBe(1);
        expect(await statusOf(request.id)).toBe("pending");
        expect((await approve(request, VAULT)).status).toBe(200);
      });

      it("an id that is not a service or a source of that vault is 404, and nothing is approved", async () => {
        const request = await start();
        for (const choice of [
          { services: [VAULT2_KEY] },
          { services: [OTHER_KEY] },
          { services: [KEY_A, `${P}nothing`] },
          // A source is given by sourceIds, never as a service.
          { services: [SOURCE] },
          { sourceIds: [VAULT2_SOURCE] },
          { sourceIds: [KEY_A] },
        ]) {
          expect({
            choice,
            ...refusal(await approve(request, VAULT, { user: USER }, choice)),
          }).toEqual({ choice, status: 404, code: "not_found" });
        }
        expect(await statusOf(request.id)).toBe("pending");
        expect(await personRow(USER)).toBeNull();
      });

      it("the body must say the services, one end at most, inside the window", async () => {
        const request = await start();
        const send = (body: Record<string, unknown>) =>
          call(
            "POST",
            `/agent-session-requests/${request.id}/approve`,
            { userCode: request.userCode, vaultId: VAULT, ...body },
            { user: USER },
          );
        for (const body of [
          {},
          { services: "every" },
          { services: "all", expiresIn: 3600, noExpiry: true },
          { services: "all", expiresIn: 299 },
          { services: "all", expiresIn: 90 * 24 * 3600 + 1 },
          {
            services: "all",
            expiresAt: new Date(Date.now() + MINUTE).toISOString(),
          },
          { services: "all", noExpiry: false },
          { services: "all", kind: "claude" },
          { services: "all", startedVia: "dashboard" },
          { services: "all", name: "" },
        ]) {
          const res = await send(body);
          expect({ body, status: res.status }).toEqual({ body, status: 422 });
        }
        expect(await statusOf(request.id)).toBe("pending");
        expect(await personRow(USER)).toBeNull();
      });

      it("the approval refuses a vault with no access record, a taken name or a full plan, and the request stays open", async () => {
        const request = await start({ name: "scout" });
        const bare = await approve(
          request,
          BARE_VAULT,
          { user: USER },
          { services: [] },
        );
        expect(refusal(bare)).toEqual({ status: 409, code: "conflict" });
        // The same details a session started directly gives.
        expect(firstIssue(bare)).toEqual({
          field: "vaultId",
          issue: "no_access_record",
        });
        await connect(VAULT, "scout");
        const taken = await approve(request, VAULT);
        expect(refusal(taken)).toEqual({ status: 409, code: "conflict" });
        expect(firstIssue(taken)).toEqual({
          field: "name",
          issue: "name_taken",
        });
        limit.reached = true;
        expect(refusal(await approve(request, VAULT2))).toEqual({
          status: 403,
          code: "forbidden",
        });
        limit.reached = false;
        expect(await statusOf(request.id)).toBe("pending");
        expect(await personRow(USER)).toBeNull();
        // Another name on the same vault is free.
        expect(
          (await approve(request, VAULT, { user: USER }, { name: "scout 2" }))
            .status,
        ).toBe(200);
      });

      it("the person who approved is checked again at the collect: access lost since then starts nothing", async () => {
        const lostVault = await start({ name: "a" });
        const suspended = await start({ name: "b" });
        const full = await start({ name: "c" });
        const gone = await start({ name: "d" });
        for (const request of [lostVault, suspended, full, gone]) {
          expect((await approve(request, VAULT)).status).toBe(200);
        }
        denied.add(VAULT);
        const lost = await poll(lostVault);
        expect(refusal(lost)).toEqual({ status: 400, code: "access_denied" });
        // The agent hears the truth: its person approved, and why nothing
        // started. Never "your person said no".
        expect(messageOf(lost)).toBe(
          "Your person approved, but the session could not be started: the person who approved can no longer use the vault. Start a new request.",
        );
        expect(firstIssue(lost)).toEqual({
          field: "session",
          issue: "vault_lost",
        });
        denied.clear();
        // A service chosen at the approval left the vault since.
        await db.secret.update({
          where: { id: KEY_B },
          data: { deletedAt: new Date() },
        });
        const goneAnswer = await poll(gone);
        expect(refusal(goneAnswer).code).toBe("access_denied");
        expect(firstIssue(goneAnswer).issue).toBe("service_gone");
        expect(messageOf(goneAnswer)).toContain("Your person approved");
        await db.secret.update({
          where: { id: KEY_B },
          data: { deletedAt: null },
        });
        limit.reached = true;
        const fullAnswer = await poll(full);
        expect(refusal(fullAnswer).code).toBe("access_denied");
        expect(firstIssue(fullAnswer).issue).toBe("not_allowed");
        limit.reached = false;
        await db.organizationMember.updateMany({
          where: { organizationId: ORG, userId: USER },
          data: { status: "suspended" },
        });
        expect(refusal(await poll(suspended)).code).toBe("access_denied");
        expect(await everySession()).toBe(0);
        // A refused collect ends the request for good.
        for (const request of [lostVault, suspended, full, gone]) {
          expect(await statusOf(request.id)).toBe("denied");
        }
        // The trail does not end at the approval: a system row says no
        // session started, and why. It names no person: the approver is an
        // id in its metadata. So the fourth has its row too, though its
        // approver, the organization's one member, was suspended by then.
        const rows = await auditRows("agent-session-request");
        const unstarted = rows.filter(
          (row) =>
            isRecord(row.metadata) && row.metadata.decision === "not_started",
        );
        expect(
          unstarted.map((row) => ({
            requestId: isRecord(row.metadata) ? row.metadata.requestId : null,
            reason: isRecord(row.metadata) ? row.metadata.reason : null,
            approvedByUserId: isRecord(row.metadata)
              ? row.metadata.approvedByUserId
              : null,
            userId: row.userId,
            actorKind: row.actorKind,
            systemActor: row.systemActor,
            status: row.status,
            workspaceId: row.workspaceId,
          })),
        ).toEqual(
          [
            { request: lostVault, reason: "vault_lost" },
            { request: gone, reason: "service_gone" },
            { request: full, reason: "not_allowed" },
            { request: suspended, reason: "vault_lost" },
          ].map(({ request, reason }) => ({
            requestId: request.id,
            reason,
            approvedByUserId: USER,
            userId: null,
            actorKind: "system",
            systemActor: "agent-session-request",
            status: "failure",
            workspaceId: VAULT,
          })),
        );
        // A poll after that hears the request is over, and nothing is
        // written twice.
        const later = await poll(lostVault);
        expect(refusal(later).code).toBe("access_denied");
        expect(messageOf(later)).toContain("Your person approved");
        expect(firstIssue(later).issue).toBe("refused");
        expect(await auditRows("agent-session-request")).toHaveLength(
          rows.length,
        );
      });

      it("an approved request that names a source a session cannot list starts nothing when collected", async () => {
        // PLANTED: no approval can store such a source now (it is refused,
        // see above). The row is what an API from before that refusal
        // wrote, and a request lives 15 minutes, so around a deploy the new
        // API collects it. The approval is real. Only the source is put in
        // by hand.
        const request = await start({ name: "old-approval" });
        expect(
          (await approve(request, VAULT, { user: USER }, { services: [KEY_B] }))
            .status,
        ).toBe(200);
        await db.agentSessionRequest.update({
          where: { id: request.id },
          data: { sourceIds: [KEYS_ONLY_SOURCE] },
        });
        const sessions = await everySession();
        await waitOutInterval(request.id);
        const collected = await poll(request);
        expect(refusal(collected)).toEqual({
          status: 400,
          code: "access_denied",
        });
        expect(firstIssue(collected)).toEqual({
          field: "session",
          issue: "refused",
        });
        expect(messageOf(collected)).toBe(
          "Your person approved, but the session could not be started: it was refused when you collected it. Start a new request.",
        );
        expect(collected.text).not.toMatch(/oc_agent_/);
        expect(await everySession()).toBe(sessions);
        const row = await db.agentSessionRequest.findUniqueOrThrow({
          where: { id: request.id },
          select: { status: true, sessionId: true },
        });
        expect(row).toEqual({ status: "denied", sessionId: null });
      });

      it("a session started this way is paused when the person who approved loses the vault, and works again when they have it back", async () => {
        const request = await start({ name: "kept" });
        expect((await approve(request, VAULT)).status).toBe(200);
        await waitOutInterval(request.id);
        const token = text(bodyOf(await poll(request)), "token");
        const me = () =>
          call("GET", "/agent-sessions/me", undefined, { bearer: token });
        expect((await me()).status).toBe(200);
        denied.add(VAULT);
        expect(refusal(await me())).toEqual({
          status: 401,
          code: "session_paused",
        });
        denied.clear();
        expect((await me()).status).toBe(200);
      });

      it("answers 503 and starts nothing when the server cannot hash", async () => {
        const request = await start();
        pepper.on = false;
        const started = await call(
          "POST",
          "/agent-session-requests",
          {},
          {
            headers: fromAddress(freshAddress()),
          },
        );
        expect(refusal(started)).toEqual({ status: 503, code: "unavailable" });
        expect((await approve(request, VAULT)).status).toBe(503);
        pepper.on = true;
        expect((await approve(request, VAULT)).status).toBe(200);
        pepper.on = false;
        expect((await poll(request)).status).toBe(503);
        expect(await everySession()).toBe(0);
      });
    });

    describe("who may call what", () => {
      it("the two answers that show a secret are never kept by a cache", async () => {
        const started = await call(
          "POST",
          "/agent-session-requests",
          {},
          {
            headers: fromAddress(freshAddress()),
          },
        );
        expect(started.status).toBe(201);
        expect(started.cacheControl).toBe("no-store");
        const request = {
          id: text(bodyOf(started), "id"),
          userCode: text(bodyOf(started), "userCode"),
          pollToken: text(bodyOf(started), "pollToken"),
        };
        expect((await approve(request, VAULT)).status).toBe(200);
        const collected = await poll(request);
        expect(collected.status).toBe(200);
        expect(collected.cacheControl).toBe("no-store");
      });

      it("the three calls of a person take a sign-in only: no credential is 401, a key 403, a session's token never", async () => {
        const request = await start();
        const made = credentials.makeCredential("key");
        await db.managingKey.create({
          data: {
            organizationId: ORG,
            userId: USER,
            tokenId: made.tokenId,
            secretHash: made.secretHash,
            name: "every permission",
            permissions: ["manage", "approve"],
            createdVia: "dashboard",
          },
        });
        const live = await connect(VAULT, "live");
        const calls: [string, Record<string, unknown>][] = [
          ["/agent-session-requests/verify", { userCode: request.userCode }],
          [
            `/agent-session-requests/${request.id}/approve`,
            { userCode: request.userCode, vaultId: VAULT, services: "all" },
          ],
          [
            `/agent-session-requests/${request.id}/deny`,
            { userCode: request.userCode },
          ],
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
          const asSession = await call("POST", path, body, {
            bearer: text(live.session, "token"),
          });
          // A session's own token is known and is not let in: 403, the
          // answer it gets on every route that is not its own.
          expect({
            path,
            status: asSession.status,
            code: (JSON.parse(asSession.text) as { error: { code: string } })
              .error.code,
          }).toEqual({ path, status: 403, code: "forbidden" });
        }
        expect(await statusOf(request.id)).toBe("pending");
        expect(await personRow(USER)).toBeNull();
      });

      it("a browser's call from a page that is not this deployment's own is refused, and counts nothing", async () => {
        const request = await start();
        const foreign = {
          user: USER,
          headers: { origin: "https://evil.example" },
        };
        expect(refusal(await verify(request.userCode, foreign))).toEqual({
          status: 403,
          code: "forbidden",
        });
        expect((await verify(wrongCode(0), foreign)).status).toBe(403);
        expect((await approve(request, VAULT, foreign)).status).toBe(403);
        expect((await deny(request, foreign)).status).toBe(403);
        expect(await statusOf(request.id)).toBe("pending");
        expect(await personRow(USER)).toBeNull();

        // The deployment's own page passes.
        const { appOrigin } = await import("../public-origins.js");
        const own = { user: USER, headers: { origin: appOrigin() } };
        expect((await verify(request.userCode, own)).status).toBe(200);
        expect((await approve(request, VAULT, own)).status).toBe(200);
      });

      it("a body that is not sent as JSON is refused, so a plain cross-site form cannot approve", async () => {
        const request = await start();
        const res = await app.request(
          `/v2/agent-session-requests/${request.id}/approve`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer s-${USER}`,
              "x-organization-id": ORG,
              "content-type": "text/plain",
            },
            body: JSON.stringify({
              userCode: request.userCode,
              vaultId: VAULT,
              services: "all",
            }),
          },
        );
        expect(res.status).toBe(400);
        expect(await statusOf(request.id)).toBe("pending");
      });

      it("the three calls of a person refuse an Idempotency-Key, so no answer is kept to replay", async () => {
        const request = await start();
        const keyed = { user: USER, headers: { "idempotency-key": "k-1" } };
        expect((await verify(request.userCode, keyed)).status).toBe(400);
        expect((await approve(request, VAULT, keyed)).status).toBe(400);
        expect((await deny(request, keyed)).status).toBe(400);
        expect(await statusOf(request.id)).toBe("pending");
      });
    });

    describe("the limit on new requests", () => {
      // The address's hour as it stands after `count` starts, written
      // straight to the counter: the first test below makes all 60 by
      // real calls.
      const hourHolds = async (address: string, count: number) => {
        const { addressThrottleKey } =
          await import("../../services/agent-session-request-throttle.js");
        await db.agentSessionRequestThrottle.create({
          data: {
            key: addressThrottleKey(address),
            windowStart: new Date(),
            count,
          },
        });
      };

      it("60 an hour from one address, then 429 that says how long and the other way in, and another address is not held back", async () => {
        const address = freshAddress();
        const headers = fromAddress(address);
        for (let n = 0; n < PER_HOUR; n += 1) await start({}, address);
        const eleventh = await call(
          "POST",
          "/agent-session-requests",
          {},
          {
            headers,
          },
        );
        expect(refusal(eleventh)).toEqual({
          status: 429,
          code: "rate_limited",
        });
        const wait = Number(eleventh.retryAfter);
        expect(wait).toBeGreaterThan(59 * 60);
        expect(wait).toBeLessThanOrEqual(60 * 60);
        // The wait in minutes, and the way that needs no request.
        expect(messageOf(eleventh)).toContain("Try again in 60 minutes.");
        expect(messageOf(eleventh)).toContain("ONECLI_AGENT_TOKEN");
        expect(await db.agentSessionRequest.count()).toBe(PER_HOUR);

        await start({}, freshAddress());
        expect(await db.agentSessionRequest.count()).toBe(PER_HOUR + 1);

        // The table holds a keyed hash, never the address.
        const rows = await db.agentSessionRequestThrottle.findMany();
        expect(JSON.stringify(rows)).not.toContain(address);
        expect(rows.filter((r) => r.key.startsWith("address:"))).toHaveLength(
          2,
        );

        // An hour on, the address may start again.
        await db.agentSessionRequestThrottle.updateMany({
          where: { count: PER_HOUR },
          data: { windowStart: new Date(Date.now() - 61 * MINUTE) },
        });
        await start({}, address);
        // 61 real calls one after the other: room for a slow machine.
      }, 30_000);

      it("one start too many at once from one address: exactly 60 are counted", async () => {
        // The hour already holds all but two, so three at once are one too
        // many. Three, not 61: the race is at the limit, and 61 calls
        // waiting on one lock run out of connections on a slow machine.
        const address = freshAddress();
        await hourHolds(address, PER_HOUR - 2);
        const headers = fromAddress(address);
        const answers = await Promise.all(
          Array.from({ length: 3 }, () =>
            call("POST", "/agent-session-requests", {}, { headers }),
          ),
        );
        expect(answers.map((a) => a.status).sort()).toEqual([201, 201, 429]);
        expect(await db.agentSessionRequest.count()).toBe(2);
        expect(
          (await db.agentSessionRequestThrottle.findFirstOrThrow()).count,
        ).toBe(PER_HOUR);
      });

      it("a forwarded-for the caller makes up moves no one out of the limit", async () => {
        const address = freshAddress();
        await hourHolds(address, PER_HOUR);
        // One more from the same caller, each time claiming another address.
        for (const claimed of ["198.51.100.1", "198.51.100.2, 10.0.0.1"]) {
          const res = await call(
            "POST",
            "/agent-session-requests",
            {},
            {
              headers: { ...fromAddress(address), "x-forwarded-for": claimed },
            },
          );
          expect(refusal(res), claimed).toEqual({
            status: 429,
            code: "rate_limited",
          });
        }
        expect(await db.agentSessionRequest.count()).toBe(0);
      });
    });

    describe("the build's throttle", () => {
      const held: string[] = [];
      const setThrottle = async (refuse: boolean | null) => {
        const { initAgentSessionRequestThrottle } =
          await import("../../providers/agent-session-request-throttle.js");
        if (refuse === null) {
          initAgentSessionRequestThrottle(null);
          return;
        }
        initAgentSessionRequestThrottle(async (c, next) => {
          held.push(`${c.req.method} ${c.req.path}`);
          if (refuse) {
            return c.json({ error: { code: "rate_limited" } }, 429);
          }
          await next();
        });
      };

      it("holds the start and the collect, before either writes, and not a person's calls", async () => {
        const request = await start();
        held.length = 0;
        await setThrottle(true);
        try {
          const started = await call(
            "POST",
            "/agent-session-requests",
            {},
            {
              headers: fromAddress(freshAddress()),
            },
          );
          expect(started.status).toBe(429);
          expect((await poll(request)).status).toBe(429);
          // Nothing written: the one request from before, its one address.
          expect(await db.agentSessionRequest.count()).toBe(1);
          expect(await db.agentSessionRequestThrottle.count()).toBe(1);
          // A person's call is not the throttle's.
          expect((await verify(request.userCode)).status).toBe(200);
          expect(held).toEqual([
            "POST /v2/agent-session-requests",
            `POST /v2/agent-session-requests/${request.id}/token`,
          ]);
        } finally {
          await setThrottle(null);
        }
      });
    });

    describe("the clean-up", () => {
      it("deletes the requests whose time ended over an hour ago, in any state, and leaves the live ones, the ones just over and the sessions", async () => {
        const live = await start();
        const pending = await start();
        const deniedOne = await start();
        expect((await deny(deniedOne)).status).toBe(200);
        const { request: used, session } = await connect();
        await db.agentSessionRequest.updateMany({
          where: { id: { in: [pending.id, deniedOne.id, used.id] } },
          data: { expiresAt: new Date(Date.now() - 61 * MINUTE) },
        });
        // One whose time ended a minute ago: its agent may still be polling,
        // and must read that the request is over, not that its token is bad.
        const justOver = await start();
        await db.agentSessionRequest.update({
          where: { id: justOver.id },
          data: { expiresAt: new Date(Date.now() - MINUTE) },
        });
        // A counter an hour old, and one whose lock still runs.
        await db.agentSessionRequestThrottle.createMany({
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

        expect(await requests.deleteExpiredSessionRequests()).toBe(3);
        expect(
          (await db.agentSessionRequest.findMany({ select: { id: true } }))
            .map((r) => r.id)
            .sort(),
        ).toEqual([live.id, justOver.id].sort());
        const late = await poll(justOver);
        expect([late.status, codeIn(late.text)]).toEqual([
          400,
          "expired_token",
        ]);
        expect(
          await db.agentSession.count({ where: { id: text(session, "id") } }),
        ).toBe(1);
        const keys = (await db.agentSessionRequestThrottle.findMany()).map(
          (r) => r.key,
        );
        expect(keys).not.toContain("address:stale");
        expect(keys).toContain("person:locked");
        // A second run finds nothing.
        expect(await requests.deleteExpiredSessionRequests()).toBe(0);
        // A poll for a deleted request reads as an unknown one.
        const gone = await poll(pending);
        expect([gone.status, codeIn(gone.text)]).toEqual([
          401,
          "unauthenticated",
        ]);
        // At the hour itself the row goes: the rule is "an hour or more".
        await db.agentSessionRequest.update({
          where: { id: justOver.id },
          data: { expiresAt: new Date(Date.now() - 60 * MINUTE) },
        });
        expect(await requests.deleteExpiredSessionRequests()).toBe(1);
      });
    });

    describe("the log", () => {
      it("no log line holds a token, a poll token or a code, through the whole flow and its refusals", async () => {
        const request = await start({ name: "quiet", runtime: "linux" });
        const lost = await start({ name: "lost", runtime: "linux" });
        await poll(request);
        await poll(request);
        await verify(wrongCode(0));
        await verify(request.userCode);
        await approve({ id: request.id, userCode: lost.userCode }, VAULT);
        await approve(request, `${P}no-such-vault`);
        await deny(lost);
        await poll(lost);
        await call("POST", `/agent-session-requests/${request.id}/token`, {
          pollToken: lost.pollToken,
        });
        expect((await approve(request, VAULT)).status).toBe(200);
        await waitOutInterval(request.id);
        const res = await poll(request);
        expect(res.status).toBe(200);
        const token = text(bodyOf(res), "token");
        await waitOutInterval(request.id);
        await poll(request);
        await requests.deleteExpiredSessionRequests();

        const everyLine = logLines.join("\n");
        // The flow is logged, by id.
        expect(everyLine).toContain(request.id);
        expect(everyLine).toContain("agent session request collected");
        for (const secret of [
          token,
          token.split("_")[3] ?? token,
          request.pollToken,
          request.pollToken.slice("oc_poll_".length),
          lost.pollToken,
          request.userCode,
          request.userCode.replace("-", ""),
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
  },
);
