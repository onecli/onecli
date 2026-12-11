// No edition pin: it runs in both CI lanes, with a stand-in access check
// (a member of the organization uses each of its vaults but the ones this
// suite keeps from them). The build's own check is private, with its own
// suite.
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
  deferred,
  proofDatabaseUrl,
  waitForBlockedBy,
  waitForLockWaiters,
} from "../../testing/pg-proof.js";
import type { AccessRequest } from "./access-requests.js";

/**
 * `/v2/access-requests` on REAL PostgreSQL: a live agent session asks for
 * one more service or for more time, and a person who can use the vault
 * answers.
 *
 * Another organization holds a vault, a service, a session and a request
 * of its own in every test, and one member of this organization cannot use
 * the first vault, so each fence is proved against rows that exist.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

const P = "v2areq-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const ORGS = [ORG, OTHER_ORG];
const OWNER = `${P}owner`;
/** A member who can use V2 and, as each test starts, not V1. */
const MEMBER = `${P}member`;
const OTHER = `${P}other`;
const USERS = [OWNER, MEMBER, OTHER];
const V1 = `${P}v1`;
const V2 = `${P}v2`;
const OV = `${P}ov`;
const VAULTS = [V1, V2, OV];
const KEY_A = `${P}key-a`;
const KEY_B = `${P}key-b`;
const APP_A = `${P}app-a`;
const V2_KEY = `${P}v2-key`;
const OTHER_KEY = `${P}other-key`;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const APP_URL = "https://app.areq.test";
/** The gateway's door for the api, so a flush after a write can be seen. */
const GATEWAY = "http://gateway.areq.test";
const DOOR_SECRET = `${P}door-`.repeat(3);

/** The vaults kept from a person, as `<user>:<vault>`. */
const kept = new Set<string>();
const keptFrom = (userId: string): string[] =>
  VAULTS.filter((vault) => kept.has(`${userId}:${vault}`));

type Db = typeof import("@onecli/db").db;
type Principal =
  import("../../services/agent-session-auth.js").AgentSessionPrincipal;
type Caller =
  import("../../services/agent-session-service.js").PersonSessionCaller;

let db: Db;
let release: () => Promise<void> = async () => {};
/**
 * Connections held at once, at most, by one case here: 1 (the case's own
 * transaction holding a lock or a row) + 2 (the calls parked on it) + 1
 * (the query that watches them).
 */
const HELD_AT_ONCE = 1 + 2 + 1;
/** This file's pool: what is held at once, and one for the app's reads. */
const POOL = HELD_AT_ONCE + 1;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let requests: typeof import("../../services/access-request-service.js");
let sessions: typeof import("../../services/agent-session-service.js");
let sessionAuth: typeof import("../../services/agent-session-auth.js");
let keys: typeof import("../../services/managing-key-service.js");
let errors: typeof import("../../services/errors.js");

interface Refusal {
  error: { code: string; message: string };
}
interface Listed {
  data: AccessRequest[];
  nextCursor: string | null;
}

const person = (userId = OWNER, organizationId = ORG): Caller => ({
  userId,
  userEmail: `${userId}@example.com`,
  organizationId,
});

const signedIn = (user = OWNER, org = ORG) => ({
  authorization: `Bearer s-${user}`,
  "x-organization-id": org,
});

const get = (path = "", headers: Record<string, string> = signedIn()) =>
  app.request(`/v2/access-requests${path}`, { headers });

const listed = async (
  query = "",
  headers: Record<string, string> = signedIn(),
): Promise<Listed> => {
  const res = await get(query, headers);
  expect({ query, status: res.status }).toEqual({ query, status: 200 });
  return (await res.json()) as Listed;
};

const answer = (
  id: string,
  body: unknown,
  headers: Record<string, string> = signedIn(),
) =>
  app.request(`/v2/access-requests/${id}`, {
    method: "PATCH",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const statusAndCode = async (res: Response) => ({
  status: res.status,
  code: res.ok ? null : ((await res.json()) as Refusal).error.code,
});

/** The error code a call is refused with, or "ok". */
const codeOf = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
    return "ok";
  } catch (err) {
    if (err instanceof errors.ServiceError) return err.code;
    throw err;
  }
};

interface Started {
  id: string;
  token: string;
  principal: Principal;
}

/** Starts a session and checks its token, as the middleware will. */
const startSession = async (
  input: Partial<
    import("../../services/agent-session-service.js").StartSessionInput
  > = {},
  caller: Caller = person(),
): Promise<Started> => {
  const { session, token } = await sessions.startAgentSession(caller, {
    vaultId: V1,
    services: [KEY_A],
    ...input,
  });
  const principal = await sessionAuth.authenticateAgentSession(token);
  if (!principal) throw new Error("the new session's token did not check out");
  return { id: session.id, token, principal };
};

/** Asks, and gives the request back. Fails on any other outcome. */
const ask = async (
  session: Started,
  input: import("../../services/access-request-service.js").AskAccessInput,
) => {
  const result = await requests.askForAccess(session.principal, input);
  if (result.kind !== "asked") throw new Error(`asked: ${result.kind}`);
  return result;
};

const servicesOf = async (sessionId: string): Promise<string[]> => {
  const rows = await db.agentSessionAccess.findMany({
    where: { sessionId },
    select: { secretId: true, appConnectionId: true },
  });
  return rows
    .map((row) => row.secretId ?? row.appConnectionId ?? "")
    .sort((a, b) => a.localeCompare(b));
};

const endOf = async (sessionId: string): Promise<Date | null> =>
  (
    await db.agentSession.findUniqueOrThrow({
      where: { id: sessionId },
      select: { expiresAt: true },
    })
  ).expiresAt;

const storedStatus = async (id: string): Promise<string> =>
  (
    await db.accessRequest.findUniqueOrThrow({
      where: { id },
      select: { status: true },
    })
  ).status;

const auditRows = () =>
  db.auditLog.findMany({
    where: { organizationId: ORG, resource: "access-request" },
    orderBy: { createdAt: "asc" },
  });

const keyOf = async (permissions: ("manage" | "approve")[]) => {
  const made = await keys.createManagingKey({
    organizationId: ORG,
    userId: OWNER,
    name: `k-${permissions.join("-")}`,
    permissions,
    expiresAt: null,
    createdVia: "api",
  });
  return { authorization: `Bearer ${made.token}` };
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
  /** For a row's lock: the statement its waiters are parked in. */
  rowStatement?: string,
): Promise<T[]> => {
  const waiting = calls.length;
  let running: Promise<T>[] = [];
  try {
    await db.$transaction(async (tx) => {
      await take(tx);
      const holder = await backendPid(tx);
      running = calls.map(async (start) => start());
      if (rowStatement === undefined) {
        await waitForBlockedBy(db, holder, {
          count: waiting,
          timeoutMs: 2_000,
        });
        return;
      }
      // A row's waiters queue behind each other: the first waits on this
      // transaction, the next on the one before it. So one is asked of
      // the holder, and all of them of the row's own statement.
      await waitForBlockedBy(db, holder, { count: 1, timeoutMs: 2_000 });
      await waitForLockWaiters(db, {
        count: waiting,
        queryLike: rowStatement,
        timeoutMs: 2_000,
      });
    });
  } catch (error) {
    // The calls still end: nothing is left running into the next test.
    await Promise.allSettled(running);
    throw error;
  }
  return Promise.all(running);
};

/** The statement an answer waits in for its request's row. */
const ROW_WAIT = "%FROM access_requests WHERE id = %FOR UPDATE%";

/** Takes an access request's row, as an answer does first. */
const rowOf = (id: string) => (tx: Tx) =>
  tx.$queryRaw`SELECT id FROM access_requests WHERE id = ${id} FOR UPDATE`;

const clean = async () => {
  await db.auditLog.deleteMany({
    where: {
      OR: [{ organizationId: { in: ORGS } }, { userId: { in: USERS } }],
    },
  });
  await db.agentSession.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.managingKey.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.appConnection.deleteMany({ where: { id: { startsWith: P } } });
  await db.appConfig.deleteMany({
    where: {
      OR: [{ id: { startsWith: P } }, { organizationId: { in: ORGS } }],
    },
  });
  await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  await db.user.deleteMany({ where: { id: { in: USERS } } });
};

describe.skipIf(!PROOF_URL)("/v2/access-requests (real PostgreSQL)", () => {
  let theirs: { session: Started; requestId: string };
  const saved = { APP_URL: process.env.APP_URL };

  beforeAll(async () => {
    process.env.APP_URL = APP_URL;
    process.env.GATEWAY_INTERNAL_URL = GATEWAY;
    process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
    // Test values, in parts so the file holds no key-shaped literal.
    process.env.OAUTH_STATE_SECRET = [
      "pg-proof-cursor-secret",
      "0123456789",
    ].join("-");
    process.env.CREDENTIAL_PEPPER_SECRET ??= [
      "pg-proof-credential-pepper",
      "0123456789ab",
    ].join("-");
    ({ db, release } = await useOwnPool(PROOF_URL ?? "", POOL));
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    const { membershipRole } =
      await import("../../testing/membership-access-check.js");
    initSessionEnforcer(async () => null);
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
            roleOf: membershipRole,
            canUseVault: async (userId, vault) =>
              !kept.has(`${userId}:${vault.id}`) &&
              (await membershipRole(userId, vault.organizationId)) !== null,
            usableVaultsWhere: (userId, organizationId, role) => ({
              organizationId,
              id: role === null ? { in: [] } : { notIn: keptFrom(userId) },
            }),
            anotherOwnerOf: async () => null,
            seesOrgRules: async () => false,
          },
          appFilter: { getAvailableProviders: async () => null },
        },
      },
    );
    requests = await import("../../services/access-request-service.js");
    sessions = await import("../../services/agent-session-service.js");
    sessionAuth = await import("../../services/agent-session-auth.js");
    keys = await import("../../services/managing-key-service.js");
    errors = await import("../../services/errors.js");
  }, 120_000);

  beforeEach(async () => {
    await clean();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("{}", { status: 200 }),
    );
    const { vaultAccessProfileCreate } =
      await import("../../services/access-profile-service.js");
    for (const org of ORGS) {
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
    kept.clear();
    kept.add(`${MEMBER}:${V1}`);
    for (const [id, workspaceId, organizationId] of [
      [KEY_A, V1, ORG],
      [KEY_B, V1, ORG],
      [V2_KEY, V2, ORG],
      [OTHER_KEY, OV, OTHER_ORG],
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
    await db.appConnection.create({
      data: {
        id: APP_A,
        provider: "github",
        label: "GitHub of the team",
        credentials: "stored-value-9d2c",
        status: "connected",
        scope: "workspace",
        workspaceId: V1,
      },
    });
    // The other organization's own session and its request.
    const session = await startSession(
      { vaultId: OV, services: [], name: "theirs" },
      person(OTHER, OTHER_ORG),
    );
    const { request } = await ask(session, { service: OTHER_KEY });
    theirs = { session, requestId: request.id };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (saved.APP_URL === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = saved.APP_URL;
    try {
      if (db) await clean();
    } finally {
      await release();
    }
  });

  describe("asking", () => {
    it("asks for a service of its vault by id, and the link is the server's own", async () => {
      const session = await startSession({ name: "builder" });
      const { request, created } = await ask(session, {
        service: KEY_B,
        reason: "I need to open the release pull request.",
      });
      expect(created).toBe(true);
      expect(request).toMatchObject({
        vaultId: V1,
        sessionId: session.id,
        sessionName: "builder",
        kind: "service",
        service: { id: KEY_B, name: KEY_B, kind: "api_key", app: null },
        wanted: null,
        moreSeconds: null,
        reason: "I need to open the release pull request.",
        status: "pending",
        url: `${APP_URL}/v/${V1}?request=${request.id}`,
        decidedAt: null,
      });
      expect(request.expiresAt.getTime() - request.createdAt.getTime()).toBe(
        DAY,
      );
      // Asking adds nothing to the session.
      expect(await servicesOf(session.id)).toEqual([KEY_A]);
    });

    it("writes an audit row of the session's own, with ids and no token", async () => {
      const session = await startSession();
      const { request } = await ask(session, { service: KEY_B });
      const rows = await auditRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: "create",
        workspaceId: V1,
        actorKind: "system",
        systemActor: "agent-session",
      });
      const text = JSON.stringify(rows);
      expect(text).toContain(request.id);
      expect(text).not.toContain(session.token);
      expect(text).not.toContain(session.token.split("_").at(-1));
    });

    it("the same thing asked again while the first waits answers the first", async () => {
      const session = await startSession();
      const first = await ask(session, { service: KEY_B });
      const again = await ask(session, { service: KEY_B, reason: "again" });
      expect(again.created).toBe(false);
      expect(again.request.id).toBe(first.request.id);
      const time = await ask(session, { moreSeconds: 3600 });
      expect((await ask(session, { moreSeconds: 3600 })).request.id).toBe(
        time.request.id,
      );
      // Another length is another request.
      expect((await ask(session, { moreSeconds: 7200 })).created).toBe(true);
      expect(
        await db.accessRequest.count({ where: { sessionId: session.id } }),
      ).toBe(3);
      // Once answered, the same ask is a new request.
      await requests.answerAccessRequest(person(), first.request.id, {
        decision: "deny",
      });
      expect((await ask(session, { service: KEY_B })).created).toBe(true);
    });

    it("refuses a service the session already has", async () => {
      const session = await startSession({ services: [KEY_A, APP_A] });
      for (const service of [KEY_A, "github"]) {
        expect(
          await codeOf(requests.askForAccess(session.principal, { service })),
        ).toBe("CONFLICT");
      }
      expect(
        await db.accessRequest.count({ where: { sessionId: session.id } }),
      ).toBe(0);
    });

    it("an app's id names the vault's one service of that app, else it is kept as words", async () => {
      // The same app and the same model provider, outside the vault's
      // fence: in another vault of this organization, and in another
      // organization. A read by name that lost its fence would find three
      // of each, and the request would be kept as words.
      const llmKey = `${P}llm-key`;
      for (const [id, workspaceId] of [
        [`${P}app-v2`, V2],
        [`${P}app-other`, OV],
      ] as const) {
        await db.appConnection.create({
          data: {
            id,
            provider: "github",
            label: id,
            credentials: "stored-value-9d2c",
            status: "connected",
            scope: "workspace",
            workspaceId,
          },
        });
      }
      for (const [id, workspaceId, organizationId] of [
        [llmKey, V1, ORG],
        [`${P}llm-key-v2`, V2, ORG],
        [`${P}llm-key-other`, OV, OTHER_ORG],
      ] as const) {
        await db.secret.create({
          data: {
            id,
            name: id,
            type: "anthropic",
            encryptedValue: "stored-value-9d2c",
            hostPattern: "api.anthropic.com",
            scope: "workspace",
            workspaceId,
            organizationId,
          },
        });
      }
      const session = await startSession();
      const github = await ask(session, { service: "GitHub" });
      expect(github.request).toMatchObject({
        service: { id: APP_A, kind: "app", app: "github" },
        wanted: null,
      });
      const anthropic = await ask(session, { service: "Anthropic" });
      expect(anthropic.request).toMatchObject({
        service: { id: llmKey, kind: "llm_key", app: "anthropic" },
        wanted: null,
      });
      // The organization is in the fence too, not only the vault: the same
      // vault read for another organization has no service of either.
      const { vaultServicesOfApp } =
        await import("../../services/agent-session-access.js");
      for (const app of ["github", "anthropic"]) {
        expect({
          app,
          found: await vaultServicesOfApp(db, OTHER_ORG, V1, app),
        }).toEqual({ app, found: { secretIds: [], connectionIds: [] } });
      }
      // The vault has no GitLab: a person adds it from the request's link.
      const slack = await ask(session, { service: "gitlab" });
      expect(slack.request).toMatchObject({ service: null, wanted: "gitlab" });
      const host = await ask(session, { service: "API.Example.com" });
      expect(host.request).toMatchObject({
        service: null,
        wanted: "api.example.com",
      });
    });

    // The shared arm of the vault's fence. The link hook here names more
    // than it should: a shared service of another organization, one that is
    // off, one that is deleted, an app that is not connected, another
    // vault's own key and app, and two rows of a shape the code never
    // writes. The fence takes a shared service only when
    // it is this organization's, shared by the organization, and usable.
    it("an app's id counts a shared service only when it is linked to the vault, is this organization's own and is usable", async () => {
      const shared = (id: string, organizationId: string) => ({
        id,
        scope: "organization",
        workspaceId: null,
        organizationId,
      });
      const key = (name: string) => ({
        name,
        type: "openai",
        encryptedValue: "stored-value-9d2c",
        hostPattern: "api.openai.com",
      });
      const app = (label: string) => ({
        label,
        provider: "gitlab",
        credentials: "stored-value-9d2c",
        status: "connected",
      });
      const S = {
        ours: `${P}sh-key`,
        otherVault: `${P}sh-key-v2`,
        otherOrg: `${P}sh-key-other`,
        off: `${P}sh-key-off`,
        gone: `${P}sh-key-gone`,
        ownOfV2: `${P}own-key-v2`,
        strayScope: `${P}stray-scope-key`,
        strayVault: `${P}stray-vault-key`,
      };
      const C = {
        ours: `${P}sh-app`,
        otherVault: `${P}sh-app-v2`,
        otherOrg: `${P}sh-app-other`,
        off: `${P}sh-app-off`,
        gone: `${P}sh-app-gone`,
        broken: `${P}sh-app-broken`,
        ownOfV2: `${P}own-app-v2`,
        strayScope: `${P}stray-scope-app`,
        strayVault: `${P}stray-vault-app`,
      };
      // Two shapes the code never writes and the database can hold: a row
      // of a vault's scope with no vault, and a row of the organization's
      // scope that names a vault. Each is kept out by one line of the
      // fence alone.
      const stray = (
        id: string,
        scope: string,
        workspaceId: string | null,
      ) => ({
        id,
        scope,
        workspaceId,
        organizationId: ORG,
      });
      const gone = new Date(Date.now() - HOUR);
      await db.secret.createMany({
        data: [
          { ...key("ours"), ...shared(S.ours, ORG) },
          { ...key("other vault"), ...shared(S.otherVault, ORG) },
          { ...key("other org"), ...shared(S.otherOrg, OTHER_ORG) },
          { ...key("off"), ...shared(S.off, ORG), enabled: false },
          { ...key("gone"), ...shared(S.gone, ORG), deletedAt: gone },
          {
            ...key("own of v2"),
            id: S.ownOfV2,
            scope: "workspace",
            workspaceId: V2,
            organizationId: ORG,
          },
          { ...key("stray scope"), ...stray(S.strayScope, "workspace", null) },
          {
            ...key("stray vault"),
            ...stray(S.strayVault, "organization", V2),
          },
        ],
      });
      await db.appConnection.createMany({
        data: [
          { ...app("ours"), ...shared(C.ours, ORG) },
          { ...app("other vault"), ...shared(C.otherVault, ORG) },
          { ...app("other org"), ...shared(C.otherOrg, OTHER_ORG) },
          { ...app("off"), ...shared(C.off, ORG), enabled: false },
          { ...app("gone"), ...shared(C.gone, ORG), deletedAt: gone },
          { ...app("broken"), ...shared(C.broken, ORG), status: "expired" },
          {
            ...app("own of v2"),
            id: C.ownOfV2,
            scope: "workspace",
            workspaceId: V2,
          },
          { ...app("stray scope"), ...stray(C.strayScope, "workspace", null) },
          {
            ...app("stray vault"),
            ...stray(C.strayVault, "organization", V2),
          },
        ],
      });
      const { initServiceLinkHooks } =
        await import("../../providers/hooks/service-link-hooks.js");
      const { vaultServicesOfApp } =
        await import("../../services/agent-session-access.js");
      // V1 is named every row but the one linked to V2 alone.
      const named = {
        secret: Object.values(S).filter((id) => id !== S.otherVault),
        connection: Object.values(C).filter((id) => id !== C.otherVault),
      };
      initServiceLinkHooks({
        linkedServiceIds: async (_client, asked) =>
          asked.vaultId === V1
            ? named[asked.table]
            : asked.vaultId === V2
              ? [asked.table === "secret" ? S.otherVault : C.otherVault]
              : [],
      });
      try {
        expect({
          openai: await vaultServicesOfApp(db, ORG, V1, "openai"),
          gitlab: await vaultServicesOfApp(db, ORG, V1, "gitlab"),
        }).toEqual({
          openai: { secretIds: [S.ours], connectionIds: [] },
          gitlab: { secretIds: [], connectionIds: [C.ours] },
        });
        // So the name is the vault's one service of that app, a shared one.
        const session = await startSession();
        const openai = await ask(session, { service: "openai" });
        expect(openai.request).toMatchObject({
          service: { id: S.ours },
          wanted: null,
        });
        const gitlab = await ask(session, { service: "gitlab" });
        expect(gitlab.request).toMatchObject({
          service: { id: C.ours },
          wanted: null,
        });
      } finally {
        initServiceLinkHooks(null);
      }
    });

    it("an id of another vault or organization, or words that are no host, are refused alike", async () => {
      const session = await startSession();
      for (const service of [
        V2_KEY,
        OTHER_KEY,
        `${P}nothing`,
        "https://api.example.com/path",
        "api.example.com/path",
        "<b>bold</b>",
        `${"a".repeat(250)}.com`,
      ]) {
        expect({
          service,
          code: await codeOf(
            requests.askForAccess(session.principal, { service }),
          ),
        }).toEqual({ service, code: "UNPROCESSABLE" });
      }
      expect(
        await db.accessRequest.count({ where: { sessionId: session.id } }),
      ).toBe(0);
    });

    it("more time on a session with no end is refused", async () => {
      const session = await startSession({ end: { never: true } });
      expect(
        await codeOf(
          requests.askForAccess(session.principal, { moreSeconds: 3600 }),
        ),
      ).toBe("UNPROCESSABLE");
    });

    it("a session may have ten requests waiting, and is told when to try again", async () => {
      const session = await startSession();
      for (let n = 0; n < requests.MAX_WAITING_ACCESS_REQUESTS; n += 1) {
        await ask(session, { service: `host-${String(n)}.example.com` });
      }
      const over = await requests.askForAccess(session.principal, {
        service: "one-more.example.com",
      });
      expect(over.kind).toBe("too_many");
      if (over.kind === "too_many") {
        expect(over.retryAfterSeconds).toBeGreaterThan(DAY / 1000 - 60);
        expect(over.retryAfterSeconds).toBeLessThanOrEqual(DAY / 1000);
      }
      // One of the ten is still answered as itself.
      expect(
        (await ask(session, { service: "host-3.example.com" })).created,
      ).toBe(false);
      // An answered request makes room.
      const [first] = (await listed(`?session=${session.id}&limit=1`)).data;
      await requests.answerAccessRequest(person(), first?.id ?? "", {
        decision: "deny",
      });
      expect(
        (await ask(session, { service: "one-more.example.com" })).created,
      ).toBe(true);
    });

    it("two asks for the same thing at once make one request", async () => {
      const session = await startSession();
      // Both are held on the session's own lock for asks, then let go.
      const both = await crossedOn(
        (tx) =>
          tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`access-request:${session.id}`}))`,
        [
          () => ask(session, { service: KEY_B }),
          () => ask(session, { service: KEY_B }),
        ],
      );
      expect(both).toHaveLength(2);
      expect(both[0]?.request.id).toBe(both[1]?.request.id);
      expect(both.map((r) => r.created).sort()).toEqual([false, true]);
    });

    it("a session that ended since its token was checked cannot ask", async () => {
      const session = await startSession();
      await sessions.endAgentSession(person(), session.id);
      expect(
        await codeOf(
          requests.askForAccess(session.principal, { service: KEY_B }),
        ),
      ).toBe("CONFLICT");
      expect(
        await db.accessRequest.count({ where: { sessionId: session.id } }),
      ).toBe(0);
    });

    it("reads its own requests and no other session's", async () => {
      const mine = await startSession();
      const mate = await startSession({ name: "mate" });
      const { request } = await ask(mine, { service: KEY_B });
      const other = await ask(mate, { service: KEY_B });
      expect(
        (await requests.getOwnAccessRequest(mine.principal, request.id)).id,
      ).toBe(request.id);
      for (const id of [other.request.id, theirs.requestId, `${P}nothing`]) {
        expect(
          await codeOf(requests.getOwnAccessRequest(mine.principal, id)),
        ).toBe("NOT_FOUND");
      }
    });
  });

  describe("the session's own calls", () => {
    const post = (token: string | null, body: unknown) =>
      app.request("/v2/access-requests", {
        method: "POST",
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const asSession = (session: Started) => ({
      authorization: `Bearer ${session.token}`,
    });

    it("asks with its token: 201 for a new request, 200 for the one that waits, and reads it back", async () => {
      const session = await startSession();
      const made = await post(session.token, {
        service: KEY_B,
        reason: "<a href=x>why</a>",
      });
      expect(made.status).toBe(201);
      const request = (await made.json()) as AccessRequest;
      expect(request).toMatchObject({
        sessionId: session.id,
        vaultId: V1,
        status: "pending",
        // Words an agent wrote, given back as they came.
        reason: "<a href=x>why</a>",
        url: `${APP_URL}/v/${V1}?request=${request.id}`,
      });
      const again = await post(session.token, { service: KEY_B });
      expect(again.status).toBe(200);
      expect(((await again.json()) as AccessRequest).id).toBe(request.id);
      const read = await get(`/${request.id}`, asSession(session));
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual(request);
      // No answer holds the token.
      expect(JSON.stringify(request)).not.toContain(session.token);
    });

    it("takes no Idempotency-Key and says why truly: the same ask sent again is the first one", async () => {
      const session = await startSession();
      const keyed = await app.request("/v2/access-requests", {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          "content-type": "application/json",
          "Idempotency-Key": "k-ask",
        },
        body: JSON.stringify({ service: KEY_B }),
      });
      expect(keyed.status).toBe(400);
      expect(await keyed.json()).toMatchObject({
        error: {
          code: "bad_request",
          // No secret is shown by an ask, so the reason names none.
          message:
            "This call does not take Idempotency-Key: a session's own calls are safe to send again. Send it without the header.",
        },
      });
      // Refused before anything was made.
      expect((await listed(`?session=${session.id}`)).data).toEqual([]);
      // What the sentence claims: without the header, twice, is one request.
      const first = await post(session.token, { service: KEY_B });
      const second = await post(session.token, { service: KEY_B });
      expect([first.status, second.status]).toEqual([201, 200]);
      expect(((await second.json()) as AccessRequest).id).toBe(
        ((await first.json()) as AccessRequest).id,
      );
      expect((await listed(`?session=${session.id}`)).data).toHaveLength(1);
    });

    it("a service it has is 409, and the eleventh waiting request is 429 with Retry-After", async () => {
      const session = await startSession();
      expect(
        await statusAndCode(await post(session.token, { service: KEY_A })),
      ).toEqual({ status: 409, code: "conflict" });
      for (let n = 0; n < requests.MAX_WAITING_ACCESS_REQUESTS; n += 1) {
        await ask(session, { service: `host-${String(n)}.example.com` });
      }
      const over = await post(session.token, { service: KEY_B });
      expect(over.status).toBe(429);
      expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(((await over.json()) as Refusal).error.code).toBe("rate_limited");
    });

    it("takes one of service and moreSeconds, within the limits", async () => {
      const session = await startSession();
      for (const body of [
        {},
        { service: KEY_B, moreSeconds: 3600 },
        { moreSeconds: 59 },
        { moreSeconds: 90 * 24 * 3600 + 1 },
        { moreSeconds: 60.5 },
        { service: "" },
        { service: "x".repeat(256) },
        { service: KEY_B, reason: "y".repeat(501) },
        { service: KEY_B, sessionId: theirs.session.id },
        { service: KEY_B, vaultId: V2 },
      ]) {
        const res = await post(session.token, body);
        expect({ body, status: res.status }).toEqual({ body, status: 422 });
      }
      expect(
        await db.accessRequest.count({ where: { sessionId: session.id } }),
      ).toBe(0);
    });

    it("only a session's token asks: a person, a key and no bearer are 401", async () => {
      const key = await keyOf(["manage", "approve"]);
      for (const headers of [signedIn(), key, {}]) {
        const res = await app.request("/v2/access-requests", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ service: KEY_B }),
        });
        expect(res.status).toBe(401);
      }
      expect(await db.accessRequest.count({ where: { vaultId: V1 } })).toBe(0);
    });

    it("another session's request, and another organization's, read as not found", async () => {
      const mine = await startSession();
      const mate = await startSession({ name: "mate" });
      const other = await ask(mate, { service: KEY_B });
      const refusals = [];
      for (const id of [other.request.id, theirs.requestId, `${P}nothing`]) {
        refusals.push(
          await statusAndCode(await get(`/${id}`, asSession(mine))),
        );
      }
      expect(refusals).toEqual(
        Array.from({ length: 3 }, () => ({ status: 404, code: "not_found" })),
      );
    });

    it("a session that ended or ran out cannot ask or read", async () => {
      const ended = await startSession();
      const expired = await startSession({ name: "late" });
      const waiting = await ask(ended, { service: KEY_B });
      await sessions.endAgentSession(person(), ended.id);
      await db.agentSession.update({
        where: { id: expired.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      for (const session of [ended, expired]) {
        expect((await post(session.token, { service: KEY_B })).status).toBe(
          401,
        );
        expect((await post(session.token, { moreSeconds: 3600 })).status).toBe(
          401,
        );
        expect(
          (await get(`/${waiting.request.id}`, asSession(session))).status,
        ).toBe(401);
      }
      expect(await db.accessRequest.count({ where: { vaultId: V1 } })).toBe(1);
    });

    it("a session whose starter lost the vault cannot ask", async () => {
      const session = await startSession(
        { vaultId: V2, services: [] },
        person(MEMBER),
      );
      expect((await post(session.token, { service: V2_KEY })).status).toBe(201);
      kept.add(`${MEMBER}:${V2}`);
      expect(
        (await post(session.token, { service: "api.example.com" })).status,
      ).toBe(401);
      expect(await db.accessRequest.count({ where: { vaultId: V2 } })).toBe(1);
    });
  });

  describe("reading, as a person", () => {
    it("lists what was asked on the vaults they can use, newest first, by page", async () => {
      const s1 = await startSession();
      const s2 = await startSession({ vaultId: V2, services: [] });
      const a = await ask(s1, { service: KEY_B });
      const b = await ask(s2, { service: V2_KEY });
      const c = await ask(s1, { moreSeconds: 600 });
      const all = await listed();
      expect(all.data.map((r) => r.id)).toEqual([
        c.request.id,
        b.request.id,
        a.request.id,
      ]);
      expect(all.nextCursor).toBeNull();
      // Never another organization's.
      expect(JSON.stringify(all)).not.toContain(theirs.requestId);
      const first = await listed("?limit=2");
      expect(first.data).toHaveLength(2);
      const next = await listed(
        `?limit=2&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
      );
      expect(next.data.map((r) => r.id)).toEqual([a.request.id]);
      expect(next.nextCursor).toBeNull();
      // A cursor is for the filters it was made with.
      expect(
        (
          await get(
            `?vault=${V1}&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
          )
        ).status,
      ).toBe(400);
    });

    it("filters by vault, session and state", async () => {
      const s1 = await startSession();
      const s2 = await startSession({ vaultId: V2, services: [] });
      const a = await ask(s1, { service: KEY_B });
      const b = await ask(s2, { service: V2_KEY });
      const c = await ask(s1, { moreSeconds: 600 });
      const d = await ask(s1, { service: "gitlab" });
      await requests.answerAccessRequest(person(), a.request.id, {
        decision: "allow",
      });
      await requests.answerAccessRequest(person(), c.request.id, {
        decision: "deny",
      });
      // Out of time, and still stored as pending.
      await db.accessRequest.update({
        where: { id: d.request.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const ids = async (query: string) =>
        (await listed(query)).data.map((r) => r.id);
      expect(await ids(`?vault=${V2}`)).toEqual([b.request.id]);
      expect(await ids(`?session=${s1.id}`)).toEqual([
        d.request.id,
        c.request.id,
        a.request.id,
      ]);
      expect(await ids("?status=pending")).toEqual([b.request.id]);
      expect(await ids("?status=allowed")).toEqual([a.request.id]);
      expect(await ids("?status=denied")).toEqual([c.request.id]);
      expect(await ids("?status=expired")).toEqual([d.request.id]);
      // Another organization's session gives an empty list, never an error.
      expect(await ids(`?session=${theirs.session.id}`)).toEqual([]);
      expect((await get("?status=waiting")).status).toBe(422);
    });

    it("a request out of time, or whose session is over, reads expired whatever is stored", async () => {
      const s1 = await startSession();
      const s2 = await startSession({ name: "second" });
      const late = await ask(s1, { service: KEY_B });
      const orphan = await ask(s2, { service: KEY_B });
      await db.accessRequest.update({
        where: { id: late.request.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await sessions.endAgentSession(person(), s2.id);
      for (const id of [late.request.id, orphan.request.id]) {
        const res = await get(`/${id}`);
        expect(((await res.json()) as AccessRequest).status).toBe("expired");
        expect(await storedStatus(id)).toBe("pending");
      }
      expect((await listed("?status=pending")).data).toEqual([]);
    });

    it("a request on a vault they cannot use, or of another organization, is not found", async () => {
      const session = await startSession();
      const { request } = await ask(session, { service: KEY_B });
      const onV2 = await ask(
        await startSession({ vaultId: V2, services: [] }),
        { service: V2_KEY },
      );
      expect((await get(`/${request.id}`)).status).toBe(200);
      const refusals = await Promise.all(
        [
          get(`/${request.id}`, signedIn(MEMBER)),
          get(`/${theirs.requestId}`),
          get(`/${P}nothing`),
        ].map(async (res) => statusAndCode(await res)),
      );
      expect(refusals).toEqual(
        Array.from({ length: 3 }, () => ({ status: 404, code: "not_found" })),
      );
      // The member sees only what waits on the vault shared with them.
      const mine = await listed("", signedIn(MEMBER));
      expect(mine.data.map((r) => r.id)).toEqual([onV2.request.id]);
    });

    it("?vault= is fenced as every list: 403 for a vault of theirs they cannot use, 404 for another organization's", async () => {
      const session = await startSession();
      await ask(session, { service: KEY_B });
      expect(
        await statusAndCode(await get(`?vault=${V1}`, signedIn(MEMBER))),
      ).toEqual({ status: 403, code: "forbidden" });
      for (const vault of [OV, `${P}nothing`]) {
        expect(await statusAndCode(await get(`?vault=${vault}`))).toEqual({
          status: 404,
          code: "not_found",
        });
      }
      // A session on a vault they cannot use names nothing they can see:
      // an empty list, as for a session that does not exist.
      expect(
        (await listed(`?session=${session.id}`, signedIn(MEMBER))).data,
      ).toEqual([]);
      expect((await listed(`?vault=${V2}`, signedIn(MEMBER))).data).toEqual([]);
    });

    it("counts what waits beside the other totals", async () => {
      const session = await startSession();
      const a = await ask(session, { service: KEY_B });
      await ask(session, { moreSeconds: 600 });
      const counts = async (headers = signedIn()) =>
        (
          (await (await app.request("/v2/counts", { headers })).json()) as {
            accessRequests: number;
          }
        ).accessRequests;
      expect(await counts()).toBe(2);
      expect(await counts(signedIn(MEMBER))).toBe(0);
      await requests.answerAccessRequest(person(), a.request.id, {
        decision: "deny",
      });
      expect(await counts()).toBe(1);
    });
  });

  describe("answering", () => {
    it("an allow adds the service to the session, with the audit row and the vault's flush", async () => {
      const session = await startSession();
      const { request } = await ask(session, { service: KEY_B });
      const res = await answer(request.id, { decision: "allow" });
      expect(res.status).toBe(200);
      const body = (await res.json()) as AccessRequest;
      expect(body).toMatchObject({
        id: request.id,
        status: "allowed",
        service: { id: KEY_B },
      });
      expect(body.decidedAt).not.toBeNull();
      expect(await servicesOf(session.id)).toEqual([KEY_A, KEY_B]);
      const rows = await auditRows();
      expect(rows.at(-1)).toMatchObject({
        action: "update",
        workspaceId: V1,
        userId: OWNER,
        actorKind: "user",
      });
      expect(rows.at(-1)?.metadata).toMatchObject({
        requestId: request.id,
        decision: "allow",
        sessionId: session.id,
        serviceId: KEY_B,
      });
      expect(JSON.stringify([body, rows])).not.toContain(session.token);
    });

    it("a deny changes the request and nothing else", async () => {
      const session = await startSession();
      const before = await endOf(session.id);
      const service = await ask(session, { service: KEY_B });
      const time = await ask(session, { moreSeconds: 3600 });
      for (const id of [service.request.id, time.request.id]) {
        const res = await answer(id, { decision: "deny" });
        expect(((await res.json()) as AccessRequest).status).toBe("denied");
      }
      expect(await servicesOf(session.id)).toEqual([KEY_A]);
      expect(await endOf(session.id)).toEqual(before);
    });

    it("an answer is taken once: a second one by another person, or another decision, is 409 and adds nothing", async () => {
      const session = await startSession();
      const service = await ask(session, { service: KEY_B });
      const time = await ask(session, { moreSeconds: 3600 });
      expect(
        (await answer(service.request.id, { decision: "allow" })).status,
      ).toBe(200);
      expect(
        (await answer(time.request.id, { decision: "allow" })).status,
      ).toBe(200);
      const end = await endOf(session.id);
      // The member can use V1 for this test.
      kept.delete(`${MEMBER}:${V1}`);
      for (const id of [service.request.id, time.request.id]) {
        for (const second of [
          answer(id, { decision: "allow" }, signedIn(MEMBER)),
          answer(id, { decision: "deny" }, signedIn(MEMBER)),
          answer(id, { decision: "deny" }),
        ]) {
          expect(await statusAndCode(await second)).toEqual({
            status: 409,
            code: "conflict",
          });
        }
        expect(await storedStatus(id)).toBe("allowed");
      }
      expect(await servicesOf(session.id)).toEqual([KEY_A, KEY_B]);
      expect(await endOf(session.id)).toEqual(end);
    });

    it("two people answering at once: one wins, the other gets 409", async () => {
      const session = await startSession();
      const before = await endOf(session.id);
      const time = await ask(session, { moreSeconds: 3600 });
      // The member can use V1 for this test.
      kept.delete(`${MEMBER}:${V1}`);
      // Each pair is held on the request's row, then let go.
      const both = await crossedOn(
        rowOf(time.request.id),
        [
          () => answer(time.request.id, { decision: "allow" }),
          () =>
            answer(time.request.id, { decision: "allow" }, signedIn(MEMBER)),
        ],
        ROW_WAIT,
      );
      expect(both.map((res) => res.status).sort()).toEqual([200, 409]);
      // Moved forward once.
      expect((await endOf(session.id))?.getTime()).toBe(
        (before?.getTime() ?? 0) + HOUR,
      );
      const service = await ask(session, { service: KEY_B });
      const mixed = await crossedOn(
        rowOf(service.request.id),
        [
          () => answer(service.request.id, { decision: "allow" }),
          () => answer(service.request.id, { decision: "deny" }),
        ],
        ROW_WAIT,
      );
      expect(mixed.map((res) => res.status).sort()).toEqual([200, 409]);
      const stored = await storedStatus(service.request.id);
      expect(await servicesOf(session.id)).toEqual(
        stored === "allowed" ? [KEY_A, KEY_B] : [KEY_A],
      );
    });

    it("the same answer sent again by the same person is 200 with the request as it is: nothing is decided, moved or audited twice", async () => {
      const session = await startSession();
      const before = await endOf(session.id);
      const time = await ask(session, { moreSeconds: 3600 });
      const audits = () =>
        db.auditLog.count({
          where: { organizationId: ORG, resource: "access-request" },
        });
      const first = await answer(time.request.id, { decision: "allow" });
      expect(first.status).toBe(200);
      const counted = await audits();
      // The first answer was lost on the way: the person's client sends it again.
      const again = await answer(time.request.id, { decision: "allow" });
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual(await first.json());
      expect((await endOf(session.id))?.getTime()).toBe(
        (before?.getTime() ?? 0) + HOUR,
      );
      expect(await audits()).toBe(counted);
      // Two of the same at once, from one person: both read 200, one decided.
      const more = await ask(session, { moreSeconds: 60 });
      const twice = await crossedOn(
        rowOf(more.request.id),
        [
          () => answer(more.request.id, { decision: "allow" }),
          () => answer(more.request.id, { decision: "allow" }),
        ],
        ROW_WAIT,
      );
      expect(twice.map((res) => res.status)).toEqual([200, 200]);
      expect((await endOf(session.id))?.getTime()).toBe(
        (before?.getTime() ?? 0) + HOUR + 60_000,
      );
      expect(await audits()).toBe(counted + 2);

      // Another decision by the same person, and the same decision by
      // another person, are both still 409.
      kept.delete(`${MEMBER}:${V1}`);
      expect(
        await statusAndCode(
          await answer(time.request.id, { decision: "deny" }),
        ),
      ).toEqual({ status: 409, code: "conflict" });
      expect(
        await statusAndCode(
          await answer(
            time.request.id,
            { decision: "allow" },
            signedIn(MEMBER),
          ),
        ),
      ).toEqual({ status: 409, code: "conflict" });
      expect(await storedStatus(time.request.id)).toBe("allowed");

      // A service request: the same service again is the same answer,
      // another service is not.
      const { request } = await ask(session, { service: "gitlab" });
      const allow = { decision: "allow", serviceId: KEY_B };
      expect((await answer(request.id, allow)).status).toBe(200);
      expect((await answer(request.id, allow)).status).toBe(200);
      expect((await answer(request.id, { decision: "allow" })).status).toBe(
        200,
      );
      expect(
        await statusAndCode(
          await answer(request.id, { decision: "allow", serviceId: APP_A }),
        ),
      ).toEqual({ status: 409, code: "conflict" });
      expect(await servicesOf(session.id)).toEqual([KEY_A, KEY_B]);

      // A denial again.
      const denied = await ask(session, { moreSeconds: 120 });
      expect(
        (await answer(denied.request.id, { decision: "deny" })).status,
      ).toBe(200);
      expect(
        (await answer(denied.request.id, { decision: "deny" })).status,
      ).toBe(200);
      expect(
        await statusAndCode(
          await answer(denied.request.id, { decision: "allow" }),
        ),
      ).toEqual({ status: 409, code: "conflict" });
    });

    describe("the gateway is told after an answer", () => {
      /** Every flush asked of the gateway from here on, by what it names. */
      const watchFlushes = () => {
        vi.mocked(fetch).mockClear();
        return (): unknown[] =>
          vi
            .mocked(fetch)
            .mock.calls.filter(
              ([url]) => String(url) === `${GATEWAY}/internal/cache/invalidate`,
            )
            .map(([, init]) => JSON.parse(String(init?.body)));
      };

      it("an allow that adds a service sends one flush, for the session's vault", async () => {
        const session = await startSession();
        const { request } = await ask(session, { service: KEY_B });
        const flushes = watchFlushes();
        expect((await answer(request.id, { decision: "allow" })).status).toBe(
          200,
        );
        expect(await servicesOf(session.id)).toEqual([KEY_A, KEY_B]);
        expect(flushes()).toEqual([{ workspaceIds: [V1] }]);
      });

      it("an allow that moves a session's end sends one flush, for the session's vault", async () => {
        const session = await startSession();
        const before = await endOf(session.id);
        const { request } = await ask(session, { moreSeconds: 3600 });
        const flushes = watchFlushes();
        expect((await answer(request.id, { decision: "allow" })).status).toBe(
          200,
        );
        expect((await endOf(session.id))?.getTime()).toBe(
          (before?.getTime() ?? 0) + HOUR,
        );
        expect(flushes()).toEqual([{ workspaceIds: [V1] }]);
      });

      it("the same allow sent again, a refused answer, an ask and a request that ran out send none", async () => {
        const session = await startSession();
        const { request } = await ask(session, { moreSeconds: 3600 });
        expect((await answer(request.id, { decision: "allow" })).status).toBe(
          200,
        );
        const flushes = watchFlushes();
        // The same answer again reads the request and changes nothing.
        expect((await answer(request.id, { decision: "allow" })).status).toBe(
          200,
        );
        // Another decision is refused.
        expect((await answer(request.id, { decision: "deny" })).status).toBe(
          409,
        );
        // An ask changes nothing an agent can reach.
        const late = await ask(session, { moreSeconds: 60 });
        // Out of time: the answer is 409 and the request closes on its own.
        await db.accessRequest.update({
          where: { id: late.request.id },
          data: { expiresAt: new Date(Date.now() - 1000) },
        });
        expect(
          (await answer(late.request.id, { decision: "allow" })).status,
        ).toBe(409);
        expect(await storedStatus(late.request.id)).toBe("expired");
        expect(flushes()).toEqual([]);
      });

      it("a deny changes nothing an agent can reach, and its audit row sends the vault's one flush", async () => {
        const session = await startSession();
        const { request } = await ask(session, { service: KEY_B });
        const flushes = watchFlushes();
        expect((await answer(request.id, { decision: "deny" })).status).toBe(
          200,
        );
        expect(flushes()).toEqual([{ workspaceIds: [V1] }]);
      });
    });

    it("a request row cannot name another vault than its session's: the database refuses it", async () => {
      const session = await startSession();
      const { request } = await ask(session, { service: "gitlab" });
      // The session is on V1. The row is keyed to its session on its vault
      // (access_requests_session_on_vault_fkey), so it cannot be moved.
      await expect(
        db.accessRequest.update({
          where: { id: request.id },
          data: { vaultId: V2 },
        }),
      ).rejects.toThrow(/access_requests_session_on_vault_fkey/);
      // And the row as it stands is not answered with another vault's service.
      expect(
        await statusAndCode(
          await answer(request.id, { decision: "allow", serviceId: V2_KEY }),
        ),
      ).toEqual({ status: 404, code: "not_found" });
      expect(await servicesOf(session.id)).toEqual([KEY_A]);
      expect(await storedStatus(request.id)).toBe("pending");
    });

    it("a request for what the vault lacked is allowed with the service that was added", async () => {
      const session = await startSession();
      const { request } = await ask(session, { service: "gitlab" });
      // No service named: the allow needs one.
      expect(
        await statusAndCode(await answer(request.id, { decision: "allow" })),
      ).toEqual({ status: 422, code: "validation_failed" });
      // A service of another vault, of another organization, or none at all.
      for (const serviceId of [V2_KEY, OTHER_KEY, `${P}nothing`]) {
        expect({
          serviceId,
          ...(await statusAndCode(
            await answer(request.id, { decision: "allow", serviceId }),
          )),
        }).toEqual({ serviceId, status: 404, code: "not_found" });
      }
      expect(await servicesOf(session.id)).toEqual([KEY_A]);
      expect(await storedStatus(request.id)).toBe("pending");
      const res = await answer(request.id, {
        decision: "allow",
        serviceId: KEY_B,
      });
      expect(res.status).toBe(200);
      expect((await res.json()) as AccessRequest).toMatchObject({
        status: "allowed",
        wanted: "gitlab",
        service: { id: KEY_B },
      });
      expect(await servicesOf(session.id)).toEqual([KEY_A, KEY_B]);
    });

    it("an app connected for a request is in no session until the allow names it, and then in that session alone", async () => {
      const asking = await startSession();
      const other = await startSession();
      const { request } = await ask(asking, { service: "gitlab" });
      const connected = `${P}app-gitlab`;
      await db.appConnection.create({
        data: {
          id: connected,
          provider: "gitlab",
          label: "GitLab of the team",
          credentials: "stored-value-4b1e",
          status: "connected",
          scope: "workspace",
          workspaceId: V1,
        },
      });
      // Connecting the app adds it to the vault, and to no session.
      expect(await servicesOf(asking.id)).toEqual([KEY_A]);
      expect(await servicesOf(other.id)).toEqual([KEY_A]);
      // The allow that names it adds it to the session that asked, alone.
      const res = await answer(request.id, {
        decision: "allow",
        serviceId: connected,
      });
      expect(res.status).toBe(200);
      expect(await storedStatus(request.id)).toBe("allowed");
      expect(await servicesOf(asking.id)).toEqual(
        [KEY_A, connected].sort((a, b) => a.localeCompare(b)),
      );
      expect(await servicesOf(other.id)).toEqual([KEY_A]);
    });

    it("serviceId is taken only where the request named no service", async () => {
      const session = await startSession();
      const service = await ask(session, { service: KEY_B });
      const time = await ask(session, { moreSeconds: 3600 });
      const lacking = await ask(session, { service: "gitlab" });
      for (const [id, decision] of [
        [service.request.id, "allow"],
        [time.request.id, "allow"],
        [lacking.request.id, "deny"],
      ] as const) {
        expect(
          await statusAndCode(await answer(id, { decision, serviceId: APP_A })),
        ).toEqual({ status: 422, code: "validation_failed" });
        expect(await storedStatus(id)).toBe("pending");
      }
      expect(await servicesOf(session.id)).toEqual([KEY_A]);
    });

    it("the service is checked against the session's vault again when the allow lands", async () => {
      const session = await startSession();
      const { request } = await ask(session, { service: KEY_B });
      // Deleted since it was asked for: it is no service of the vault now.
      await db.secret.update({
        where: { id: KEY_B },
        data: { deletedAt: new Date() },
      });
      expect(
        ((await (await get(`/${request.id}`)).json()) as AccessRequest).service,
      ).toBeNull();
      expect(
        await statusAndCode(await answer(request.id, { decision: "allow" })),
      ).toEqual({ status: 404, code: "not_found" });
      expect(await servicesOf(session.id)).toEqual([KEY_A]);
      expect(await storedStatus(request.id)).toBe("pending");
    });

    it("a shared service the vault lost is no longer named by its request, to a person or in a list, and its allow is 404", async () => {
      // The organization's key, shared with V1 for now (the build's answer).
      const SHARED = `${P}shared-key`;
      await db.secret.create({
        data: {
          id: SHARED,
          name: "Team reports key",
          type: "generic",
          encryptedValue: "stored-value-9d2c",
          hostPattern: "reports.example.com",
          scope: "organization",
          workspaceId: null,
          organizationId: ORG,
        },
      });
      const linked = new Set([V1]);
      const { initServiceLinkHooks } =
        await import("../../providers/hooks/service-link-hooks.js");
      initServiceLinkHooks({
        linkedServiceIds: async (_client, asked) =>
          asked.table === "secret" && linked.has(asked.vaultId) ? [SHARED] : [],
      });
      try {
        const session = await startSession();
        const { request } = await ask(session, { service: SHARED });
        const read = async () =>
          ((await (await get(`/${request.id}`)).json()) as AccessRequest)
            .service;
        const inList = async () =>
          (await listed(`?vault=${V1}`)).data.find((r) => r.id === request.id)
            ?.service;
        expect(await read()).toMatchObject({
          id: SHARED,
          name: "Team reports key",
        });
        expect(await inList()).toMatchObject({ id: SHARED });
        // The sharing is taken away from this vault: it stays the
        // organization's key, live and on.
        linked.delete(V1);
        expect(await read()).toBeNull();
        expect(await inList()).toBeNull();
        expect(
          await statusAndCode(await answer(request.id, { decision: "allow" })),
        ).toEqual({ status: 404, code: "not_found" });
        expect(await servicesOf(session.id)).toEqual([KEY_A]);
        // Shared again but turned off: not usable, so still not named.
        linked.add(V1);
        await db.secret.update({
          where: { id: SHARED },
          data: { enabled: false },
        });
        expect(await read()).toBeNull();
      } finally {
        initServiceLinkHooks(null);
      }
    });

    it("an allow of time moves the end forward by what was asked", async () => {
      const session = await startSession({ end: { in: 3600 } });
      const before = await endOf(session.id);
      const { request } = await ask(session, { moreSeconds: 7200 });
      expect((await answer(request.id, { decision: "allow" })).status).toBe(
        200,
      );
      expect((await endOf(session.id))?.getTime()).toBe(
        (before?.getTime() ?? 0) + 2 * HOUR,
      );
      const rows = await auditRows();
      expect(rows.at(-1)?.metadata).toMatchObject({
        decision: "allow",
        kind: "time",
        moreSeconds: 7200,
        expiresAt: (await endOf(session.id))?.toISOString(),
      });
    });

    it("no allow moves an end past 90 days from now", async () => {
      const session = await startSession({ end: { in: 80 * 24 * 3600 } });
      const { request } = await ask(session, { moreSeconds: 60 * 24 * 3600 });
      const sent = Date.now();
      expect((await answer(request.id, { decision: "allow" })).status).toBe(
        200,
      );
      const end = (await endOf(session.id))?.getTime() ?? 0;
      expect(end).toBeGreaterThanOrEqual(sent + 90 * DAY);
      expect(end).toBeLessThanOrEqual(Date.now() + 90 * DAY);
    });

    it("no allow moves an end past the end of the key that started the session", async () => {
      const keyEnd = new Date(Date.now() + 2 * HOUR);
      const { key } = await keys.createManagingKey({
        organizationId: ORG,
        userId: OWNER,
        name: "starter",
        permissions: ["manage"],
        expiresAt: keyEnd,
        createdVia: "api",
      });
      const session = await startSession(
        { end: { in: 3600 } },
        { ...person(), keyId: key.id, permissions: ["manage"] },
      );
      const { request } = await ask(session, { moreSeconds: 24 * 3600 });
      expect((await answer(request.id, { decision: "allow" })).status).toBe(
        200,
      );
      expect(await endOf(session.id)).toEqual(keyEnd);
    });

    it("an allow after the session ended is 409, the request closes, and the session stays ended", async () => {
      const session = await startSession();
      const service = await ask(session, { service: KEY_B });
      const time = await ask(session, { moreSeconds: 3600 });
      await sessions.endAgentSession(person(), session.id);
      const ended = await db.agentSession.findUniqueOrThrow({
        where: { id: session.id },
      });
      expect(
        await statusAndCode(
          await answer(service.request.id, { decision: "allow" }),
        ),
      ).toEqual({ status: 409, code: "conflict" });
      expect(
        await statusAndCode(
          await answer(time.request.id, { decision: "allow" }),
        ),
      ).toEqual({ status: 409, code: "conflict" });
      expect(await storedStatus(service.request.id)).toBe("expired");
      expect(await storedStatus(time.request.id)).toBe("expired");
      expect(await servicesOf(session.id)).toEqual([KEY_A]);
      expect(
        await db.agentSession.findUniqueOrThrow({ where: { id: session.id } }),
      ).toEqual(ended);
      expect(
        await sessionAuth.authenticateAgentSession(session.token),
      ).toBeNull();
    });

    it("an allow against an end at once: the end wins, the allow is 409, the request closes and nothing is added", async () => {
      const asks = [{ service: KEY_B }, { moreSeconds: 3600 }];
      for (const [i, wanted] of asks.entries()) {
        const session = await startSession({ name: `raced ${i}` });
        const before = await endOf(session.id);
        const { request } = await ask(session, wanted);
        // The end holds the session's row and has not committed yet.
        const gate = deferred();
        const written = deferred();
        const ending = db.$transaction(async (tx) => {
          await tx.agentSession.updateMany({
            where: { id: session.id },
            data: { endedAt: new Date() },
          });
          written.release();
          await gate.promise;
        });
        await written.promise;
        // The allow locks its request, then waits for the session's row.
        const allowing = answer(request.id, { decision: "allow" });
        await waitForLockWaiters(db, { queryLike: "%agent_sessions%" });
        gate.release();
        await ending;
        expect(await statusAndCode(await allowing)).toEqual({
          status: 409,
          code: "conflict",
        });
        expect(await storedStatus(request.id)).toBe("expired");
        expect(await servicesOf(session.id)).toEqual([KEY_A]);
        expect(await endOf(session.id)).toEqual(before);
        expect(
          await sessionAuth.authenticateAgentSession(session.token),
        ).toBeNull();
      }
    });

    it("a session that ran out is not brought back by an allow of time", async () => {
      const session = await startSession();
      const { request } = await ask(session, { moreSeconds: 3600 });
      const past = new Date(Date.now() - 1000);
      await db.agentSession.update({
        where: { id: session.id },
        data: { expiresAt: past },
      });
      expect(
        await statusAndCode(await answer(request.id, { decision: "allow" })),
      ).toEqual({ status: 409, code: "conflict" });
      expect(await endOf(session.id)).toEqual(past);
    });

    it("a request out of time takes no answer", async () => {
      const session = await startSession();
      const { request } = await ask(session, { service: KEY_B });
      await db.accessRequest.update({
        where: { id: request.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      for (const decision of ["allow", "deny"]) {
        expect(
          await statusAndCode(await answer(request.id, { decision })),
        ).toEqual({ status: 409, code: "conflict" });
      }
      expect(await servicesOf(session.id)).toEqual([KEY_A]);
      expect(await storedStatus(request.id)).toBe("expired");
    });

    it("only a person who can use the vault answers: anyone else is 404 and changes nothing", async () => {
      const session = await startSession();
      const { request } = await ask(session, { service: KEY_B });
      for (const [what, res] of [
        [
          "member",
          await answer(request.id, { decision: "allow" }, signedIn(MEMBER)),
        ],
        [
          "other organization",
          await answer(
            request.id,
            { decision: "allow" },
            signedIn(OTHER, OTHER_ORG),
          ),
        ],
        ["theirs", await answer(theirs.requestId, { decision: "allow" })],
      ] as const) {
        expect({ what, ...(await statusAndCode(res)) }).toEqual({
          what,
          status: 404,
          code: "not_found",
        });
      }
      expect(await storedStatus(request.id)).toBe("pending");
      expect(await storedStatus(theirs.requestId)).toBe("pending");
      expect(await servicesOf(session.id)).toEqual([KEY_A]);
    });

    it("a key needs approve to list, read and answer, and manage is refused", async () => {
      const session = await startSession();
      const { request } = await ask(session, { service: KEY_B });
      const manage = await keyOf(["manage"]);
      for (const res of [
        await get("", manage),
        await get(`/${request.id}`, manage),
        await answer(request.id, { decision: "allow" }, manage),
      ]) {
        expect(res.status).toBe(403);
      }
      expect(await storedStatus(request.id)).toBe("pending");
      const approve = await keyOf(["approve"]);
      expect((await listed("", approve)).data.map((r) => r.id)).toEqual([
        request.id,
      ]);
      expect((await get(`/${request.id}`, approve)).status).toBe(200);
      expect(
        (await answer(request.id, { decision: "allow" }, approve)).status,
      ).toBe(200);
      expect(await servicesOf(session.id)).toEqual([KEY_A, KEY_B]);
      // Its own organization only.
      expect((await get(`/${theirs.requestId}`, approve)).status).toBe(404);
    });

    it("a stored key that still holds use works as a key without it", async () => {
      // `use` is no longer a permission, but a server of the release before
      // can still write such a row after the migration ran.
      const stored = async (permissions: string[]) => {
        const made = await keys.createManagingKey({
          organizationId: ORG,
          userId: OWNER,
          name: `stored-${permissions.join("-")}`,
          // Made as a key of today, then rewritten as the stored row.
          permissions: ["approve"],
          expiresAt: null,
          createdVia: "api",
        });
        await db.managingKey.update({
          where: { id: made.key.id },
          data: { permissions },
        });
        return { authorization: `Bearer ${made.token}` };
      };
      const call = (
        key: Record<string, string>,
        method: string,
        path: string,
        body?: unknown,
      ) =>
        app.request(path, {
          method,
          headers: { ...key, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      const session = await startSession();
      const { request } = await ask(session, { service: KEY_B });
      const sessionsBefore = await db.agentSession.count({
        where: { organizationId: ORG },
      });
      const start = { vaultId: V1, services: "all" };

      const useOnly = await stored(["use"]);
      const useAndApprove = await stored(["use", "approve"]);
      for (const [name, key] of [
        ["use", useOnly],
        ["use and approve", useAndApprove],
      ] as const) {
        for (const [what, res] of [
          [
            "start a session",
            await call(key, "POST", "/v2/agent-sessions", start),
          ],
          ["list sessions", await call(key, "GET", "/v2/agent-sessions")],
          [
            "end a session",
            await call(key, "DELETE", `/v2/agent-sessions/${session.id}`),
          ],
          ["list vaults", await call(key, "GET", "/v2/vaults")],
          ["read a vault", await call(key, "GET", `/v2/vaults/${V1}`)],
          [
            "list its services",
            await call(key, "GET", `/v2/vaults/${V1}/services`),
          ],
          ["list keys", await call(key, "GET", "/v2/keys")],
        ] as const) {
          expect({ name, what, ...(await statusAndCode(res)) }).toEqual({
            name,
            what,
            status: 403,
            code: "forbidden",
          });
        }
      }
      // Approve is not held by the first, and still works for the second.
      for (const res of [
        await get("", useOnly),
        await get(`/${request.id}`, useOnly),
        await answer(request.id, { decision: "allow" }, useOnly),
      ]) {
        expect(res.status).toBe(403);
      }
      expect(await storedStatus(request.id)).toBe("pending");
      expect((await listed("", useAndApprove)).data.map((r) => r.id)).toEqual([
        request.id,
      ]);
      expect(
        (await answer(request.id, { decision: "allow" }, useAndApprove)).status,
      ).toBe(200);
      expect(await servicesOf(session.id)).toEqual([KEY_A, KEY_B]);
      // Nothing was started or ended by either.
      expect(
        await db.agentSession.count({ where: { organizationId: ORG } }),
      ).toBe(sessionsBefore);
      expect(
        (
          await db.agentSession.findUniqueOrThrow({
            where: { id: session.id },
            select: { endedAt: true },
          })
        ).endedAt,
      ).toBeNull();
      // The person reads both keys, with no `use` in the answer.
      const list = await app.request("/v2/keys", { headers: signedIn() });
      expect(list.status).toBe(200);
      const shown = (
        (await list.json()) as {
          data: { name: string; permissions: string[] }[];
        }
      ).data.map((key) => [key.name, key.permissions]);
      expect(shown).toEqual(
        expect.arrayContaining([
          ["stored-use", []],
          ["stored-use-approve", ["approve"]],
        ]),
      );
    });

    it("a session's token lists nothing and answers nothing", async () => {
      const session = await startSession();
      const { request } = await ask(session, { service: KEY_B });
      const token = { authorization: `Bearer ${session.token}` };
      // 403, not 401: a live session's token is no person's key, and its
      // holder is not told to sign in again.
      expect((await get("", token)).status).toBe(403);
      expect(
        (await answer(request.id, { decision: "allow" }, token)).status,
      ).toBe(403);
      expect(await storedStatus(request.id)).toBe("pending");
      expect(await servicesOf(session.id)).toEqual([KEY_A]);
    });

    it("refuses a body that is not a decision", async () => {
      const session = await startSession();
      const { request } = await ask(session, { service: KEY_B });
      for (const body of [
        {},
        { decision: "approve" },
        { decision: "allow", sessionId: session.id },
        { decision: "allow", moreSeconds: 999999 },
      ]) {
        expect((await answer(request.id, body)).status).toBe(422);
      }
      expect(await storedStatus(request.id)).toBe("pending");
    });
  });

  describe("a service that leaves its vault", () => {
    const stored = (id: string) =>
      db.accessRequest.findUniqueOrThrow({
        where: { id },
        select: { status: true, decidedAt: true, decidedByUserId: true },
      });

    const service = (
      id: string,
      init: { method: string; body?: unknown },
      path = "",
    ) =>
      app.request(`/v2/services/${id}${path}`, {
        method: init.method,
        headers: { ...signedIn(), "content-type": "application/json" },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });

    /**
     * One session on V1 waiting for a key and for an app, one on V2
     * waiting for V2's key. The other organization's request waits too.
     */
    const waiting = async () => {
      const session = await startSession();
      const key = (await ask(session, { service: KEY_B })).request.id;
      const appRequest = (await ask(session, { service: APP_A })).request.id;
      const onV2 = await startSession({ vaultId: V2, services: [] });
      const v2Key = (await ask(onV2, { service: V2_KEY })).request.id;
      return { session, key, app: appRequest, v2Key };
    };

    const expectClosed = async (id: string) => {
      const row = await stored(id);
      expect(row.status).toBe("expired");
      expect(row.decidedAt).not.toBeNull();
      expect(row.decidedByUserId).toBeNull();
      // Like any request that was answered: 409, and nothing is added.
      expect(
        await statusAndCode(await answer(id, { decision: "allow" })),
      ).toEqual({ status: 409, code: "conflict" });
      expect(
        await statusAndCode(await answer(id, { decision: "deny" })),
      ).toEqual({
        status: 409,
        code: "conflict",
      });
      expect((await stored(id)).status).toBe("expired");
    };

    const expectWaiting = async (ids: string[]) => {
      for (const id of ids)
        expect(await stored(id)).toEqual({
          status: "pending",
          decidedAt: null,
          decidedByUserId: null,
        });
    };

    /**
     * What the write's own audit row says it closed (Q8 b): a number, and
     * nothing else about the requests.
     */
    const closedInAudit = async (action: string, serviceId: string) => {
      const row = await db.auditLog.findFirstOrThrow({
        where: {
          organizationId: ORG,
          action,
          metadata: { path: ["serviceId"], equals: serviceId },
        },
        orderBy: { createdAt: "desc" },
        select: { metadata: true },
      });
      const metadata = row.metadata as Record<string, unknown>;
      expect(JSON.stringify(metadata)).not.toContain("requestId");
      return metadata.closedRequests;
    };

    it("a deleted key closes its waiting request, and no other", async () => {
      const w = await waiting();
      expect((await service(KEY_B, { method: "DELETE" })).status).toBe(204);
      await expectClosed(w.key);
      expect(await closedInAudit("delete", KEY_B)).toBe(1);
      await expectWaiting([w.app, w.v2Key, theirs.requestId]);
      expect(await servicesOf(w.session.id)).toEqual([KEY_A]);
      // It leaves the person's waiting list.
      const { data } = await listed(`?vault=${V1}&status=pending`);
      expect(data.map((request) => request.id)).toEqual([w.app]);
    });

    it("a deleted app closes its waiting request, and no other", async () => {
      const w = await waiting();
      expect((await service(APP_A, { method: "DELETE" })).status).toBe(204);
      await expectClosed(w.app);
      expect(await closedInAudit("delete", APP_A)).toBe(1);
      await expectWaiting([w.key, w.v2Key, theirs.requestId]);
    });

    it("a delete that closes nothing says 0, and two sessions' requests are counted as 2", async () => {
      expect((await service(APP_A, { method: "DELETE" })).status).toBe(204);
      expect(await closedInAudit("delete", APP_A)).toBe(0);
      const first = await startSession();
      const second = await startSession();
      await ask(first, { service: KEY_B });
      await ask(second, { service: KEY_B });
      expect((await service(KEY_B, { method: "DELETE" })).status).toBe(204);
      expect(await closedInAudit("delete", KEY_B)).toBe(2);
    });

    // The old doors count too. Each is called as a person calls it, on
    // /v1, with the vault named in the header.
    const v1 = (method: string, path: string) =>
      app.request(`/v1${path}`, {
        method,
        headers: { ...signedIn(), "x-workspace-id": V1 },
      });
    const lastAudit = async (resource: string, action: string) =>
      (
        await db.auditLog.findFirstOrThrow({
          where: { workspaceId: V1, resource, action, status: "success" },
          orderBy: { createdAt: "desc" },
          select: { metadata: true },
        })
      ).metadata;

    it("the old secrets delete says how many requests it closed", async () => {
      const w = await waiting();
      const second = await startSession();
      await ask(second, { service: KEY_B });
      expect((await v1("DELETE", `/secrets/${KEY_B}`)).status).toBe(204);
      await expectClosed(w.key);
      expect(await lastAudit("secret", "delete")).toEqual({
        secretId: KEY_B,
        closedRequests: 2,
      });
      await expectWaiting([w.app, w.v2Key, theirs.requestId]);
    });

    it("an app's settings deleted say how many requests their connections' going closed", async () => {
      const w = await waiting();
      const second = await startSession();
      await ask(second, { service: APP_A });
      await db.appConfig.create({
        data: {
          id: `${P}config`,
          scope: "workspace",
          workspaceId: V1,
          provider: "github",
          enabled: true,
        },
      });
      expect((await v1("DELETE", "/apps/github/config")).status).toBe(204);
      await expectClosed(w.app);
      expect(await lastAudit("app-config", "delete")).toEqual({
        provider: "github",
        closedRequests: 2,
      });
      await expectWaiting([w.key, w.v2Key, theirs.requestId]);
    });

    /** The requests of a session that still wait, by the service named. */
    const stillWaiting = (sessionId: string, id: string) =>
      db.accessRequest.count({
        where: {
          sessionId,
          status: "pending",
          OR: [{ secretId: id }, { appConnectionId: id }],
        },
      });

    // Q8 (a): an ask and a delete that cross. Each is forced, not hoped
    // for: the test holds a row one of them must lock, and lets go only
    // when it is seen waiting there.
    /** The /v2 delete, and the old secrets door, each answering a status. */
    const byV2 = async (id: string) =>
      (await service(id, { method: "DELETE" })).status;
    const byOldSecretsDoor = async (id: string) => {
      const secrets = await import("../../services/secret-service.js");
      await secrets.deleteSecret({ workspaceId: V1 }, id, { count: 0 });
      return 204;
    };
    /** An app's settings removed: every connection of the app goes. */
    const bySettingsRemoved = async () => {
      await db.appConfig.create({
        data: {
          id: `${P}config`,
          scope: "workspace",
          workspaceId: V1,
          provider: "github",
          enabled: true,
        },
      });
      const configs = await import("../../services/app-config-service.js");
      await configs.deleteAppConfig({ workspaceId: V1 }, "github", {
        count: 0,
      });
      return 204;
    };

    it.each([
      ["key", KEY_B, byV2],
      ["app", APP_A, byV2],
      // This door closes the requests before it touches the key's row,
      // so only the close's own hold on that row makes it wait.
      ["key, deleted through the old secrets door,", KEY_B, byOldSecretsDoor],
      // This door finds the connections it takes, holds their rows, then
      // closes: the hold in expireConnectionRequestsInTx. Its delete
      // unlinks the request from the app, so the request is found by
      // its own id below, never by the app.
      ["app, taken with its app's settings,", APP_A, bySettingsRemoved],
    ])(
      "an ask that has read a %s when its delete starts leaves no request waiting for it",
      async (_kind, id, remove) => {
        const session = await startSession();
        let asked: Promise<unknown> = Promise.resolve();
        let deleting: Promise<number> | undefined;
        await db.$transaction(async (tx) => {
          // The ask's insert points at its session, so it waits for this
          // row: by then it has read the service, and found it.
          await tx.$queryRaw`SELECT id FROM agent_sessions WHERE id = ${session.id} FOR UPDATE`;
          const holder = await backendPid(tx);
          asked = requests
            .askForAccess(session.principal, { service: id })
            .catch((error: unknown) => error);
          await waitForBlockedBy(db, holder, { count: 1, timeoutMs: 2_000 });
          // The delete starts now. It ends at once, or it waits for the ask.
          deleting = remove(id);
          await Promise.race([
            deleting,
            waitForLockWaiters(db, { count: 2, timeoutMs: 5_000 }).catch(
              () => undefined,
            ),
          ]);
        });
        // The ask came first, so it is answered: a request was made.
        const made = await asked;
        expect(made).toMatchObject({ kind: "asked", created: true });
        // The delete waited for it, and closed it.
        expect(await deleting).toBe(204);
        await expectClosed((made as { request: { id: string } }).request.id);
        expect(await stillWaiting(session.id, id)).toBe(0);
        expect(
          await db.accessRequest.count({
            where: { sessionId: session.id, status: "pending" },
          }),
        ).toBe(0);
        // The route's audit row counts it, also when the app's delete
        // closed it after its own commit.
        if (remove === byV2) {
          expect(await closedInAudit("delete", id)).toBe(1);
        }
      },
    );

    it("an ask that reads a key while its delete is open leaves no request waiting for it", async () => {
      // A first session waits for the key: the delete has that request to
      // close, and the test holds its row. So the delete stays open, the
      // key still there for anyone who reads.
      const first = await startSession();
      const held = (await ask(first, { service: KEY_B })).request.id;
      const second = await startSession();
      let asked: Promise<unknown> = Promise.resolve();
      let deleting: Promise<Response> | undefined;
      await db.$transaction(async (tx) => {
        await rowOf(held)(tx);
        const holder = await backendPid(tx);
        deleting = Promise.resolve(service(KEY_B, { method: "DELETE" }));
        await waitForBlockedBy(db, holder, { count: 1, timeoutMs: 2_000 });
        asked = requests
          .askForAccess(second.principal, { service: KEY_B })
          .catch((error: unknown) => error);
        // The ask ends at once, or it waits for the delete.
        await Promise.race([
          asked,
          waitForLockWaiters(db, { count: 2, timeoutMs: 5_000 }).catch(
            () => undefined,
          ),
        ]);
      });
      // The ask waited for the delete, read the key again and answers as
      // an ask sent after it: the key is no service of the vault.
      expect(await asked).toMatchObject({ code: "UNPROCESSABLE" });
      expect(
        await db.accessRequest.count({ where: { sessionId: second.id } }),
      ).toBe(0);
      expect((await deleting)?.status).toBe(204);
      await expectClosed(held);
      expect(await stillWaiting(second.id, KEY_B)).toBe(0);
    });

    it("a restore does not bring the request back", async () => {
      const w = await waiting();
      expect((await service(KEY_B, { method: "DELETE" })).status).toBe(204);
      expect(
        (await service(KEY_B, { method: "POST" }, "/restore")).status,
      ).toBe(200);
      await expectClosed(w.key);
      // The agent asks again, and that one can be allowed.
      const again = await ask(w.session, { service: KEY_B });
      expect(again.request.id).not.toBe(w.key);
      expect(
        (await answer(again.request.id, { decision: "allow" })).status,
      ).toBe(200);
      expect(await servicesOf(w.session.id)).toEqual([KEY_A, KEY_B]);
    });

    it("a key moved to another vault closes the request of the vault it left", async () => {
      const w = await waiting();
      const res = await service(KEY_B, {
        method: "PATCH",
        body: { vaultId: V2 },
      });
      expect(res.status).toBe(200);
      await expectClosed(w.key);
      expect(await closedInAudit("move", KEY_B)).toBe(1);
      await expectWaiting([w.app, w.v2Key, theirs.requestId]);
    });

    it("the old secrets door closes the request too, and an id that is no secret of the vault closes nothing", async () => {
      const w = await waiting();
      const secrets = await import("../../services/secret-service.js");
      // KEY_B is V1's: named through V2 it is not found, and nothing closes.
      expect(
        await codeOf(
          secrets.deleteSecret({ workspaceId: V2 }, KEY_B, { count: 0 }),
        ),
      ).toBe("NOT_FOUND");
      await expectWaiting([w.key, w.app, w.v2Key, theirs.requestId]);
      await secrets.deleteSecret({ workspaceId: V1 }, KEY_B, { count: 0 });
      await expectClosed(w.key);
      await expectWaiting([w.app, w.v2Key, theirs.requestId]);
    });

    it("an app's settings removed take its connections, and close the requests that waited for them, and no other", async () => {
      const w = await waiting();
      await db.appConfig.create({
        data: {
          id: `${P}config`,
          scope: "workspace",
          workspaceId: V1,
          provider: "github",
          enabled: true,
        },
      });
      const configs = await import("../../services/app-config-service.js");
      await configs.deleteAppConfig({ workspaceId: V1 }, "github", {
        count: 0,
      });
      expect(
        await db.appConnection.findUnique({ where: { id: APP_A } }),
      ).toBeNull();
      await expectClosed(w.app);
      await expectWaiting([w.key, w.v2Key, theirs.requestId]);
      const { data } = await listed(`?vault=${V1}&status=pending`);
      expect(data.map((request) => request.id)).toEqual([w.key]);
    });

    /** A second app of V1, with a session waiting for it. */
    const appWaiting = async (
      id: string,
      provider: string,
      appConfigId?: string,
    ) => {
      await db.appConnection.create({
        data: {
          id,
          provider,
          label: `${provider} of the team`,
          credentials: "stored-value-7c3a",
          status: "connected",
          scope: "workspace",
          workspaceId: V1,
          ...(appConfigId === undefined ? {} : { appConfigId }),
        },
      });
      const session = await startSession({ name: `wants ${id}` });
      return (await ask(session, { service: id })).request.id;
    };

    const gone = async (id: string) =>
      expect(await db.appConnection.findUnique({ where: { id } })).toBeNull();

    it("an organization's settings removed take the vaults' connections made with them, and close their requests. A request already answered keeps its answer", async () => {
      const w = await waiting();
      const config = `${P}config-org`;
      await db.appConfig.create({
        data: {
          id: config,
          scope: "organization",
          organizationId: ORG,
          provider: "github",
          enabled: true,
        },
      });
      await db.appConnection.update({
        where: { id: APP_A },
        data: { appConfigId: config },
      });
      // One more request for the same app, denied before the delete.
      const other = await startSession({ name: "denied before" });
      const denied = (await ask(other, { service: APP_A })).request.id;
      // The second ask for the same app waits beside the first.
      expect((await answer(denied, { decision: "deny" })).status).toBe(200);
      const before = await db.accessRequest.findUniqueOrThrow({
        where: { id: denied },
        select: { status: true, appConnectionId: true, decidedAt: true },
      });
      expect([before.status, before.appConnectionId]).toEqual([
        "denied",
        APP_A,
      ]);
      const configs = await import("../../services/app-config-service.js");
      // The write tells its caller how many requests it closed, for the
      // audit row: the one that waited, not the one already denied. No
      // connection is the organization's own here, so the count is the
      // sum over the vaults' connections made with these settings.
      const closed = { count: 0 };
      await configs.deleteAppConfig({ organizationId: ORG }, "github", closed);
      expect(closed).toEqual({ count: 1 });
      await gone(APP_A);
      await expectClosed(w.app);
      await expectWaiting([w.key, w.v2Key, theirs.requestId]);
      // Only what still waited is closed: the denied one is as it was.
      const after = await db.accessRequest.findUniqueOrThrow({
        where: { id: denied },
        select: { status: true, decidedAt: true },
      });
      expect(after).toEqual({
        status: "denied",
        decidedAt: before.decidedAt,
      });
    });

    it("an organization's settings turned on take the connections made with the platform's client, and close their requests", async () => {
      const w = await waiting();
      const { providersForConfigKey } =
        await import("../../apps/oauth/groups.js");
      const member = providersForConfigKey("google")[0];
      if (!member) throw new Error("google has no member app");
      const minted = `${P}app-minted`;
      const request = await appWaiting(minted, member);
      await db.appConfig.create({
        data: {
          id: `${P}config-google`,
          scope: "organization",
          organizationId: ORG,
          provider: "google",
          enabled: false,
        },
      });
      const configs = await import("../../services/app-config-service.js");
      // Counted for the audit row. Nothing was made with the vendor's row
      // and no connection is the organization's own, so the count is the
      // sum over what the platform's client made.
      const closed = { count: 0 };
      await configs.toggleAppConfigEnabled(
        { organizationId: ORG },
        member,
        true,
        closed,
      );
      expect(closed).toEqual({ count: 1 });
      await gone(minted);
      await expectClosed(request);
      await expectWaiting([w.key, w.app, w.v2Key, theirs.requestId]);
    });

    it("an organization's settings saved for a vendor take the connections made with an old per-app row, and close their requests", async () => {
      const w = await waiting();
      const { providersForConfigKey } =
        await import("../../apps/oauth/groups.js");
      const member = providersForConfigKey("google")[0];
      if (!member) throw new Error("google has no member app");
      const legacy = `${P}config-legacy`;
      await db.appConfig.create({
        data: {
          id: legacy,
          scope: "organization",
          organizationId: ORG,
          provider: member,
          enabled: true,
        },
      });
      const old = `${P}app-legacy`;
      const request = await appWaiting(old, member, legacy);
      const configs = await import("../../services/app-config-service.js");
      const closed = { count: 0 };
      await configs.upsertAppConfig(
        { organizationId: ORG },
        member,
        { clientId: "client-id-of-the-org" },
        [{ name: "clientId", label: "Client ID" }],
        closed,
      );
      // Counted for the audit row. The connection has settings behind it,
      // so the platform's sum passes it by: the count is the old row's.
      expect(closed).toEqual({ count: 1 });
      await gone(old);
      await expectClosed(request);
      await expectWaiting([w.key, w.app, w.v2Key, theirs.requestId]);
      // The old row went too, and the vendor's one row stands.
      expect(
        (
          await db.appConfig.findMany({
            where: { organizationId: ORG },
            select: { provider: true },
          })
        ).map((row) => row.provider),
      ).toEqual(["google"]);
    });

    it("closes many connections' requests by the caller's own scope, never by the connection alone", async () => {
      const w = await waiting();
      const { expireConnectionRequestsInTx } =
        await import("../../services/access-request-expiry.js");
      // The right connection named from another organization, another
      // organization's vault and another vault of its own: nothing closes.
      for (const scope of [
        { organizationId: OTHER_ORG },
        { workspaceId: OV },
        { workspaceId: V2 },
      ]) {
        expect(
          await db.$transaction((tx) =>
            expireConnectionRequestsInTx(tx, scope, { id: APP_A }),
          ),
        ).toBe(0);
      }
      await expectWaiting([w.key, w.app, w.v2Key, theirs.requestId]);
      // No scope at all is refused, never read as "every request".
      await expect(
        db.$transaction((tx) =>
          expireConnectionRequestsInTx(tx, {}, { id: APP_A }),
        ),
      ).rejects.toThrow("TenantScope must have");
      expect(
        await db.$transaction((tx) =>
          expireConnectionRequestsInTx(
            tx,
            { organizationId: ORG },
            { id: APP_A },
          ),
        ),
      ).toBe(1);
      expect((await stored(w.app)).status).toBe("expired");
      await expectWaiting([w.key, w.v2Key, theirs.requestId]);
    });

    it("closes by the organization and the vault, never by the service alone", async () => {
      const w = await waiting();
      const { expireServiceRequestsInTx } =
        await import("../../services/access-request-expiry.js");
      const key = { table: "secret", id: KEY_B } as const;
      // The right service under another organization, and under another
      // vault of its own organization: nothing closes.
      for (const from of [
        { organizationId: OTHER_ORG, vaultId: V1 },
        { organizationId: OTHER_ORG, vaultId: null },
        { organizationId: ORG, vaultId: V2 },
      ]) {
        expect(
          await db.$transaction((tx) =>
            expireServiceRequestsInTx(tx, from, key),
          ),
        ).toBe(0);
      }
      await expectWaiting([w.key, w.app, w.v2Key, theirs.requestId]);
      expect(
        await db.$transaction((tx) =>
          expireServiceRequestsInTx(
            tx,
            { organizationId: ORG, vaultId: V1 },
            key,
          ),
        ),
      ).toBe(1);
      expect((await stored(w.key)).status).toBe("expired");
    });
  });
});
