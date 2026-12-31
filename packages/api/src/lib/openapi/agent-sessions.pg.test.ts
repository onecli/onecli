import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { useOwnPool } from "../../testing/pg-own-pool.js";
import { backendPid, proofDatabaseUrl } from "../../testing/pg-proof.js";
import { BRIDGE, NEW_CA } from "../../testing/gateway-ca-fixture.js";
import { errorBodySchema } from "./errors.js";

/**
 * `/v2/agent-sessions` and `/v2/agent-sessions/me` on a real PostgreSQL,
 * through the app: what the token is, who may read and end a session, what
 * a session reads about itself, and that the gateway is told after each
 * change. The rules themselves are proved in
 * `services/agent-session-service.pg.test.ts`.
 *
 *   POLICY_PROOF_DATABASE_URL=postgresql://... pnpm --filter @onecli/api test
 *
 * Without that variable the suite is skipped.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let release: () => Promise<void> = async () => {};
/**
 * Connections held at once, at most, by one case here: 1 (the case's own
 * transaction holding the lock) + 2 (the calls parked on it) + 1 (the query
 * that watches them).
 */
const HELD_AT_ONCE = 1 + 2 + 1;
/** This file's pool: what is held at once, and one for the app's reads. */
const POOL = HELD_AT_ONCE + 1;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

const P = "sessroute-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const VAULT = `${P}vault`;
const OTHER_VAULT = `${P}other-vault`;
const USER = `${P}user`;
const OTHER_USER = `${P}other-user`;
const KEY_A = `${P}key-a`;
const KEY_B = `${P}key-b`;
const OTHER_KEY = `${P}other-key`;
const SOURCE = `${P}source`;
const KEYS_ONLY_SOURCE = `${P}keys-only-source`;
const PERSON = "Bearer person-of-user";
const OTHER_PERSON = "Bearer person-of-other";
const GATEWAY = "http://gateway.internal.test";
const INTERNAL_SECRET = "internal".repeat(5);
const STORED = "stored-value-9d2c";

const gateway: {
  checks: unknown[];
  flushes: unknown[];
  answer: () => Response;
  /** Which session each door for a session's calls was asked about. */
  heldAsks: SessionAsk[];
  /** What the door for a session's waiting calls answers. */
  held: () => Response;
  /** The calls the gateway keeps, each for one session of one vault. */
  kept: KeptCall[];
  outcomeAsks: (SessionAsk & { id: string; wait: string | null })[];
  /** What the door for one call's outcome answers. */
  outcome: (asked: SessionAsk & { id: string }) => Response;
  cancelAsks: (SessionAsk & { id: string })[];
  /** What the door that cancels a call answers. */
  cancel: (asked: SessionAsk & { id: string }) => Response;
} = {
  checks: [],
  flushes: [],
  answer: () => new Response("{}"),
  heldAsks: [],
  held: () => Response.json({ requests: [] }),
  kept: [],
  outcomeAsks: [],
  outcome: (asked) => keptOutcome(asked),
  cancelAsks: [],
  cancel: (asked) => keptCancel(asked),
};

interface SessionAsk {
  vault: string | null;
  session: string | null;
}

interface KeptCall {
  id: string;
  vault: string;
  session: string;
  state: string;
  answer: Record<string, unknown> | null;
  /** Whether the same call sent again gets this answer. Absent: the
   *  gateway's answer has no such field at all. */
  readAgain?: boolean;
  /** Its kept answer was dropped. */
  dropped: boolean;
}

/** As the gateway does: a call is found only by the session it is kept
 *  for, on that session's vault. Any other asker gets 404. */
const keptFor = (asked: SessionAsk & { id: string }) =>
  gateway.kept.find(
    (call) =>
      call.id === asked.id &&
      call.vault === asked.vault &&
      call.session === asked.session,
  );

/** One call's outcome as the gateway's door answers it, with more than the
 *  api may pass on. */
const keptOutcome = (asked: SessionAsk & { id: string }) => {
  const call = keptFor(asked);
  if (!call) return new Response("{}", { status: 404 });
  return Response.json({
    id: call.id,
    state: call.state,
    method: "POST",
    host: `${KEY_A}.example.com`,
    path: `/v1/refunds/${call.id}`,
    createdAt: "2026-01-01T00:01:00Z",
    expiresAt: "2026-01-01T00:16:00Z",
    answer: call.answer,
    readAgain: call.readAgain,
    workspaceId: call.vault,
    session: { id: call.session, name: "its-name" },
    ruleId: "rule-of-the-vault",
    requestHeaders: { authorization: STORED },
    requestBody: STORED,
    summary: { action: "Refund a payment" },
  });
};

const keptCancel = (asked: SessionAsk & { id: string }) => {
  const call = keptFor(asked);
  if (!call) return new Response("{}", { status: 404 });
  if (call.state === "cancelled" || call.dropped)
    return Response.json({ cancelled: "already" });
  if (call.state === "answered" && call.readAgain) {
    call.readAgain = false;
    call.dropped = true;
    return Response.json({ cancelled: "dropped" });
  }
  if (call.state !== "waiting") return new Response("{}", { status: 409 });
  call.state = "cancelled";
  return Response.json({ cancelled: "now" });
};

const keep = (
  id: string,
  session: string,
  given: Partial<
    Pick<KeptCall, "vault" | "state" | "answer" | "readAgain">
  > = {},
) => {
  gateway.kept.push({
    id,
    vault: VAULT,
    session,
    state: "waiting",
    answer: null,
    readAgain: false,
    dropped: false,
    ...given,
  });
};

/** A call the gateway holds, as its door answers it, with more than the
 *  api may pass on. */
const heldRow = (
  id: string,
  minute: number,
  session: { id: string; name: string } | null,
) => ({
  id,
  workspaceId: VAULT,
  method: "POST",
  host: `${KEY_A}.example.com`,
  path: `/v1/refunds/${id}`,
  createdAt: `2026-01-01T00:${String(minute).padStart(2, "0")}:00Z`,
  expiresAt: `2026-01-01T00:${String(minute + 3).padStart(2, "0")}:00Z`,
  app: "refunds-app",
  ruleId: "rule-of-the-vault",
  headers: { authorization: STORED },
  body: STORED,
  summary: {
    action: "Refund a payment",
    details: [{ label: "Amount", value: "summary-text-41" }],
  },
  ...(session ? { session } : {}),
});

const ownHeld = (token: string) =>
  app.request("/v2/agent-sessions/me/approvals", { headers: bearer(token) });
const ownCall = (token: string, id: string, query = "") =>
  app.request(`/v2/agent-sessions/me/approvals/${id}${query}`, {
    headers: bearer(token),
  });
const cancelOwnCall = (token: string, id: string) =>
  app.request(`/v2/agent-sessions/me/approvals/${id}`, {
    method: "DELETE",
    headers: bearer(token),
  });

/**
 * What a session's own reads answered, read as each route declares it: an
 * answer that is not of that shape fails here. The routes load with the
 * app, after the environment is set.
 */
const heldOf = async (res: Response) => {
  const { agentSessionHeldCallListSchema } =
    await import("./agent-sessions-me.js");
  return agentSessionHeldCallListSchema.parse(await res.json());
};
const outcomeOf = async (res: Response) => {
  const { agentSessionCallOutcomeSchema } =
    await import("./agent-sessions-me.js");
  return agentSessionCallOutcomeSchema.parse(await res.json());
};
/** The error of an answer that is an error and nothing beside it. */
const errorIn = (body: unknown) => errorBodySchema.strict().parse(body).error;
const errorOf = async (res: Response) => errorIn(await res.json());

const personHeaders = (who = PERSON, org = ORG) => ({
  authorization: who,
  "x-organization-id": org,
  "content-type": "application/json",
});
const bearer = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
/**
 * The page where a person answers a session's held calls, as the session's
 * own reads name it: on the dashboard's address, as the link an agent shows
 * its person to start a session is.
 */
const approvePage = async (sessionId: string) => {
  const { appOrigin } = await import("../public-origins.js");
  return `${appOrigin()}/approve/${VAULT}/${sessionId}`;
};

interface Session {
  id: string;
  name: string;
  status: string;
}
interface Started {
  token: string;
  session: Session;
}

const start = async (
  body: Record<string, unknown> = {},
  headers: Record<string, string> = personHeaders(),
) =>
  app.request("/v2/agent-sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ vaultId: VAULT, services: [KEY_A], ...body }),
  });

const started = async (
  given: Record<string, unknown> = {},
  headers?: Record<string, string>,
): Promise<Started> => {
  const res = await start(given, headers);
  expect(res.status).toBe(201);
  const answer = (await res.json()) as Session & { token: string };
  return { token: answer.token, session: answer };
};

const makeKey = async (permissions: string[], name = permissions.join("-")) => {
  const res = await app.request("/v2/keys", {
    method: "POST",
    headers: personHeaders(),
    body: JSON.stringify({ name, permissions }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { key: string }).key;
};

describe.skipIf(!PROOF_URL)("agent session routes (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
    // The api's way to the gateway. Every call out of this process is
    // answered here: nothing leaves it.
    process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
    process.env.GATEWAY_INTERNAL_URL = GATEWAY;
    process.env.GATEWAY_CA_CERT = BRIDGE + NEW_CA;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const raw = init?.body;
        const body: unknown = typeof raw === "string" ? JSON.parse(raw) : null;
        if (url === `${GATEWAY}/internal/check`) {
          gateway.checks.push(body);
          return gateway.answer();
        }
        if (url.startsWith(`${GATEWAY}/internal/approvals/`)) {
          const { pathname, searchParams } = new URL(url);
          const asked = {
            vault: searchParams.get("workspaceId"),
            session: searchParams.get("sessionId"),
          };
          const [, , , id = "", door] = pathname.split("/");
          if (id === "session" && door === undefined) {
            gateway.heldAsks.push(asked);
            return gateway.held();
          }
          if (door === "outcome" && init?.method === "GET") {
            gateway.outcomeAsks.push({
              ...asked,
              id,
              wait: searchParams.get("wait"),
            });
            return gateway.outcome({ ...asked, id });
          }
          if (door === undefined && init?.method === "DELETE") {
            gateway.cancelAsks.push({ ...asked, id });
            return gateway.cancel({ ...asked, id });
          }
          // No other door is this file's: a call to one is a failure.
          return new Response("{}", { status: 500 });
        }
        gateway.flushes.push({ url, body });
        return new Response("{}", { status: 200 });
      }),
    );
    ({ db, release } = await useOwnPool(PROOF_URL ?? "", POOL));
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    const { testCapabilities } =
      await import("../../testing/build-capabilities.js");
    initSessionEnforcer(async () => null);
    const memberOf = async (userId: string, organizationId: string) =>
      (await db.organizationMember.count({
        where: { userId, organizationId, status: { not: "suspended" } },
      })) > 0;
    app = createApiApp(
      {
        getSession: async (request) => {
          const sent = request.headers.get("authorization");
          if (sent === PERSON) {
            return { id: `${USER}-auth`, email: `${USER}@example.com` };
          }
          if (sent === OTHER_PERSON) {
            return {
              id: `${OTHER_USER}-auth`,
              email: `${OTHER_USER}@example.com`,
            };
          }
          return null;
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
          capabilities: testCapabilities(false),
        },
      },
    );
  });

  const reset = async () => {
    const orgs = { in: [ORG, OTHER_ORG] };
    const users = { in: [USER, OTHER_USER] };
    const vaults = { in: [VAULT, OTHER_VAULT] };
    await db.auditLog.deleteMany({ where: { organizationId: orgs } });
    await db.idempotencyKey.deleteMany({ where: { organizationId: orgs } });
    await db.agentSession.deleteMany({ where: { organizationId: orgs } });
    await db.identity.deleteMany({ where: { organizationId: orgs } });
    await db.managingKey.deleteMany({ where: { userId: users } });
    await db.policyRuleV2.deleteMany({ where: { workspaceId: vaults } });
    await db.vaultConnection.deleteMany({ where: { id: { startsWith: P } } });
    await db.secret.deleteMany({ where: { id: { startsWith: P } } });
    // By organization: a test may add a vault of its own.
    await db.workspace.deleteMany({ where: { organizationId: orgs } });
    await db.accessProfile.deleteMany({ where: { organizationId: orgs } });
    await db.organizationMember.deleteMany({
      where: { organizationId: orgs },
    });
    await db.organization.deleteMany({ where: { id: orgs } });
    await db.user.deleteMany({ where: { id: users } });
  };

  beforeEach(async () => {
    await reset();
    gateway.checks = [];
    gateway.flushes = [];
    gateway.answer = () => new Response("{}");
    gateway.heldAsks = [];
    gateway.held = () => Response.json({ requests: [] });
    gateway.kept = [];
    gateway.outcomeAsks = [];
    gateway.outcome = keptOutcome;
    gateway.cancelAsks = [];
    gateway.cancel = keptCancel;
    const { vaultAccessProfileCreate } =
      await import("../../services/access-profile-service.js");
    for (const [org, user, vault] of [
      [ORG, USER, VAULT],
      [OTHER_ORG, OTHER_USER, OTHER_VAULT],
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
      await db.workspace.create({
        data: {
          id: vault,
          name: vault,
          slug: vault,
          organizationId: org,
          createdByUserId: user,
          accessProfile: vaultAccessProfileCreate(org),
        },
      });
    }
    for (const [id, workspaceId, organizationId] of [
      [KEY_A, VAULT, ORG],
      [KEY_B, VAULT, ORG],
      [OTHER_KEY, OTHER_VAULT, OTHER_ORG],
    ] as const) {
      await db.secret.create({
        data: {
          id,
          name: id,
          type: "generic",
          encryptedValue: STORED,
          hostPattern: `${id}.example.com`,
          scope: "workspace",
          workspaceId,
          organizationId,
        },
      });
    }
    await db.vaultConnection.create({
      data: {
        id: SOURCE,
        workspaceId: VAULT,
        provider: "bitwarden",
        status: "paired",
      },
    });
    // A second secret manager of the vault.
    await db.vaultConnection.create({
      data: {
        id: KEYS_ONLY_SOURCE,
        workspaceId: VAULT,
        provider: "onepassword",
        status: "paired",
      },
    });
  });

  afterAll(async () => {
    // The fetch stand-in goes first: a reset that fails must not leave it
    // to the next file in the fork.
    vi.unstubAllGlobals();
    try {
      if (db) await reset();
    } finally {
      await release();
    }
  });

  it("refuses any secret manager at the start and on a running session, and writes nothing", async () => {
    const message =
      "Secret managers are no longer added to sessions. Point a key at an item instead.";
    const refusal = {
      code: "validation_failed",
      message,
      details: [{ field: "sourceIds", issue: "source_not_listable", message }],
    };
    const rows = () =>
      Promise.all([
        db.agentSession.count({ where: { organizationId: ORG } }),
        db.agentSessionAccess.count({ where: { organizationId: ORG } }),
        db.auditLog.count({ where: { organizationId: ORG } }),
      ]);
    const before = await rows();
    for (const sourceIds of [[SOURCE], [KEYS_ONLY_SOURCE], [`${P}nothing`]]) {
      const res = await start({ name: "with-source", sourceIds });
      expect(res.status).toBe(422);
      expect(
        ((await res.json()) as { error: Record<string, unknown> }).error,
      ).toMatchObject(refusal);
    }
    expect(await rows()).toEqual(before);

    // A running session: a secret manager's id is no service of the
    // vault, so it is not found, and its list is as it was.
    const running = await started({ name: "running" });
    const after = await rows();
    for (const id of [SOURCE, KEYS_ONLY_SOURCE]) {
      const added = await app.request(
        `/v2/agent-sessions/${running.session.id}/services/${id}`,
        { method: "PUT", headers: personHeaders() },
      );
      expect(added.status).toBe(404);
    }
    // No session and no row is written (the refusals themselves are
    // audited).
    expect((await rows()).slice(0, 2)).toEqual(after.slice(0, 2));
  });

  it("an old row naming a secret manager is never shown", async () => {
    // What an earlier build left: a session given a source. No write here
    // makes this row, and every read ignores it.
    const upgraded = await started({ name: "upgraded" });
    await db.agentSessionAccess.create({
      data: {
        organizationId: ORG,
        sessionId: upgraded.session.id,
        externalSourceId: SOURCE,
      },
    });
    const read = await app.request(
      `/v2/agent-sessions/${upgraded.session.id}`,
      { headers: personHeaders() },
    );
    expect(read.status).toBe(200);
    const body = (await read.json()) as {
      services: { id: string; kind: string }[];
      serviceCount: number;
    };
    expect(body.services.map((s) => s.id)).toEqual([KEY_A]);
    expect(body.services.some((s) => s.kind === "source")).toBe(false);
    expect(body.serviceCount).toBe(1);
  });

  it("starts a session, shows the token once and stores only its hash", async () => {
    const res = await start({ name: "ci", sourceIds: [] });
    expect(res.status).toBe(201);
    // Shown once, so never kept by a cache on the way.
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    const body = JSON.parse(text) as Session & {
      token: string;
      services: { id: string }[];
    };
    expect(body.token).toMatch(/^oc_agent_/);
    expect(body.status).toBe("live");
    expect(body.services.map((s) => s.id)).toEqual([KEY_A]);
    expect(text).not.toContain(STORED);

    const everything = JSON.stringify([
      await db.agentSession.findMany({ where: { organizationId: ORG } }),
      await db.auditLog.findMany({ where: { organizationId: ORG } }),
    ]);
    expect(everything).not.toContain(body.token);

    // No later read shows it.
    const read = await app.request(`/v2/agent-sessions/${body.id}`, {
      headers: personHeaders(),
    });
    expect(read.status).toBe(200);
    const readText = await read.text();
    expect(readText).not.toContain(body.token);
    expect(readText).not.toContain("tokenHash");
  });

  it("refuses Idempotency-Key on start, so the token is never stored", async () => {
    const res = await start(
      {},
      { ...personHeaders(), "idempotency-key": "retry-1" },
    );
    expect(res.status).toBe(400);
    expect(
      await db.agentSession.count({ where: { organizationId: ORG } }),
    ).toBe(0);
    expect(
      await db.idempotencyKey.count({ where: { organizationId: ORG } }),
    ).toBe(0);
  });

  it("answers 404 for another organization's vault, service and session", async () => {
    expect((await start({ vaultId: OTHER_VAULT })).status).toBe(404);
    expect((await start({ services: [OTHER_KEY] })).status).toBe(404);
    const mine = await started();
    for (const [method, path, body] of [
      ["GET", `/v2/agent-sessions/${mine.session.id}`, undefined],
      ["PATCH", `/v2/agent-sessions/${mine.session.id}`, { name: "x" }],
      ["DELETE", `/v2/agent-sessions/${mine.session.id}`, undefined],
      [
        "PUT",
        `/v2/agent-sessions/${mine.session.id}/services/${KEY_B}`,
        undefined,
      ],
      [
        "DELETE",
        `/v2/agent-sessions/${mine.session.id}/services/${KEY_A}`,
        undefined,
      ],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: personHeaders(OTHER_PERSON, OTHER_ORG),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    const list = await app.request("/v2/agent-sessions", {
      headers: personHeaders(OTHER_PERSON, OTHER_ORG),
    });
    expect(((await list.json()) as { data: unknown[] }).data).toEqual([]);
    // The list's ?vault= is fenced as every list's is: no empty page for a
    // vault of another organization.
    const byTheirVault = await app.request(
      `/v2/agent-sessions?vault=${OTHER_VAULT}`,
      { headers: personHeaders() },
    );
    expect(byTheirVault.status).toBe(404);
    const byMyVault = await app.request(`/v2/agent-sessions?vault=${VAULT}`, {
      headers: personHeaders(),
    });
    expect(byMyVault.status).toBe(200);
    const still = await db.agentSession.findUniqueOrThrow({
      where: { id: mine.session.id },
    });
    expect(still.endedAt).toBeNull();
    expect(still.name).toBe(mine.session.name);
  });

  it("lists by a service, and an id of another organization is an empty list", async () => {
    const given = await started({ name: "given" });
    await started({ name: "not-given", services: [KEY_B] });
    const theirs = await start(
      { vaultId: OTHER_VAULT, services: [OTHER_KEY] },
      personHeaders(OTHER_PERSON, OTHER_ORG),
    );
    expect(theirs.status).toBe(201);
    const ids = async (query: string) => {
      const res = await app.request(`/v2/agent-sessions?${query}`, {
        headers: personHeaders(),
      });
      expect(res.status, query).toBe(200);
      const page = (await res.json()) as {
        data: { id: string }[];
        nextCursor: string | null;
      };
      return page.data.map((s) => s.id);
    };
    expect(await ids(`service=${KEY_A}&vault=${VAULT}&status=live`)).toEqual([
      given.session.id,
    ]);
    expect(await ids(`service=${KEY_A}&status=ended`)).toEqual([]);
    expect(await ids(`service=${OTHER_KEY}`)).toEqual([]);
    expect(await ids("service=made-up-id")).toEqual([]);
  });

  // A name is a label, not a handle: a session is found by its id.
  it("takes a name another live session on the vault has, at a start and at a rename", async () => {
    const first = await started({ name: "same" });
    const again = await started({ name: "same" });
    expect(again.session.id).not.toBe(first.session.id);
    const other = await started({ name: "other" });
    const renamed = await app.request(
      `/v2/agent-sessions/${other.session.id}`,
      {
        method: "PATCH",
        headers: personHeaders(),
        body: JSON.stringify({ name: "same" }),
      },
    );
    expect(renamed.status).toBe(200);
    expect(
      await db.agentSession.count({ where: { vaultId: VAULT, name: "same" } }),
    ).toBe(3);
  });

  /**
   * Resolves once `count` backends wait behind the lock of `holder`: on it,
   * or in the line behind one that waits on it (a second call for a row
   * waits on the first one's place in the line, not on the holder).
   */
  const waitForLineBehind = async (holder: number, count: number) => {
    const deadline = Date.now() + 4_000;
    for (;;) {
      const rows = await db.$queryRaw<Array<{ n: bigint }>>`
        WITH RECURSIVE behind(pid) AS (
          SELECT pid FROM pg_stat_activity
           WHERE ${holder}::int = ANY(pg_blocking_pids(pid))
          UNION
          SELECT a.pid FROM pg_stat_activity a
            JOIN behind b ON b.pid = ANY(pg_blocking_pids(a.pid))
        )
        SELECT count(*)::bigint AS n FROM behind`;
      if (Number(rows[0]?.n ?? 0) >= count) return;
      if (Date.now() > deadline) {
        throw new Error(`no ${count} calls came to wait behind the lock`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  /**
   * Takes a lock in a transaction of its own and holds it while the calls
   * start, one at a time: the next starts only once the one before stands
   * in the line behind that very lock. So the calls really cross, and in
   * the order given. Nothing here waits on time.
   */
  const crossUnder = async <T>(
    lock: (
      tx: Parameters<Parameters<Db["$transaction"]>[0]>[0],
    ) => Promise<unknown>,
    crossing: Array<() => Promise<T>>,
  ): Promise<T[]> => {
    const calls: Promise<T>[] = [];
    await db.$transaction(async (tx) => {
      await lock(tx);
      const holder = await backendPid(tx);
      for (const call of crossing) {
        calls.push(call());
        await waitForLineBehind(holder, calls.length);
      }
    });
    return Promise.all(calls);
  };

  it("a moved end against an end at once: the session is ended, and its end is not moved after", async () => {
    const { session } = await started({ expiresIn: 3600 });
    const before = await db.agentSession.findUniqueOrThrow({
      where: { id: session.id },
      select: { expiresAt: true },
    });
    const wanted = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const path = `/v2/agent-sessions/${session.id}`;

    // Both calls need the session's row. The end stands first in the
    // line, the move behind it, with the session still live when it began.
    const [ended, moved] = await crossUnder(
      (tx) =>
        tx.$queryRaw`SELECT id FROM agent_sessions WHERE id = ${session.id} FOR UPDATE`,
      [
        async () =>
          app.request(path, { method: "DELETE", headers: personHeaders() }),
        async () =>
          app.request(path, {
            method: "PATCH",
            headers: personHeaders(),
            body: JSON.stringify({ expiresAt: wanted.toISOString() }),
          }),
      ],
    );

    expect(ended!.status).toBe(204);
    // The move came after the end: refused, and the end is where it was.
    expect(moved!.status).toBe(409);
    const after = await db.agentSession.findUniqueOrThrow({
      where: { id: session.id },
      select: { expiresAt: true, endedAt: true },
    });
    expect(after.endedAt).toBeInstanceOf(Date);
    expect(after.expiresAt?.toISOString()).toBe(
      before.expiresAt?.toISOString(),
    );
    const read = await app.request(path, { headers: personHeaders() });
    expect(((await read.json()) as Session).status).toBe("ended");
  });

  it("flushes the session's vault once, and never the organization, on a start, an add, a remove and an end", async () => {
    const flushed = () => {
      const sent = gateway.flushes.map(
        (flush) => (flush as { body: unknown }).body,
      );
      gateway.flushes = [];
      return sent;
    };
    const vaultOnce = [{ workspaceIds: [VAULT] }];
    flushed();
    const { session } = await started();
    expect(flushed()).toEqual(vaultOnce);
    const path = `/v2/agent-sessions/${session.id}`;
    for (const method of ["PUT", "DELETE"]) {
      const res = await app.request(`${path}/services/${KEY_B}`, {
        method,
        headers: personHeaders(),
      });
      expect(res.status).toBe(204);
      expect(flushed()).toEqual(vaultOnce);
    }
    const ended = await app.request(path, {
      method: "DELETE",
      headers: personHeaders(),
    });
    expect(ended.status).toBe(204);
    expect(flushed()).toEqual(vaultOnce);
    // The control: a write that is not a session's still reaches the
    // organization.
    const key = await app.request("/v2/keys", {
      method: "POST",
      headers: personHeaders(),
      body: JSON.stringify({ name: "flush-control", permissions: ["manage"] }),
    });
    expect(key.status).toBe(201);
    expect(flushed()).toContainEqual({ organizationId: ORG });
  });

  it("a start by a key against that key's revoke at once: no session of a revoked key is left live", async () => {
    const made = await app.request("/v2/keys", {
      method: "POST",
      headers: personHeaders(),
      body: JSON.stringify({ name: "crossed", permissions: ["manage"] }),
    });
    expect(made.status).toBe(201);
    const key = (await made.json()) as { id: string; key: string };

    // The start reads its key, then waits for the organization's lock,
    // held here. The revoke comes while the start is still open: it must
    // wait for the start, behind the key's row, and end what it started.
    const [startedByKey, revoked] = await crossUnder(
      (tx) =>
        tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-session-limit:${ORG}`}))`,
      [
        async () => start({ name: "crossing" }, bearer(key.key)),
        async () =>
          app.request(`/v2/keys/${key.id}`, {
            method: "DELETE",
            headers: personHeaders(),
          }),
      ],
    );

    expect(revoked!.status).toBe(204);
    expect(startedByKey!.status).toBe(201);
    const session = (await startedByKey!.json()) as Session & {
      token: string;
    };
    const row = await db.agentSession.findUniqueOrThrow({
      where: { id: session.id },
      select: { endedAt: true, startedByKeyId: true },
    });
    expect(row.startedByKeyId).toBe(key.id);
    expect(row.endedAt).toBeInstanceOf(Date);
    const own = await app.request("/v2/agent-sessions/me", {
      headers: bearer(session.token),
    });
    expect(own.status).toBe(401);
    // And the other order: a start after the revoke starts nothing.
    expect((await start({ name: "late" }, bearer(key.key))).status).toBe(401);
    expect(
      await db.agentSession.count({
        where: { startedByKeyId: key.id, endedAt: null },
      }),
    ).toBe(0);
  });

  it("a key that is revoked ends the sessions it started, and the gateway is told of their vault in the same call", async () => {
    const made = await app.request("/v2/keys", {
      method: "POST",
      headers: personHeaders(),
      body: JSON.stringify({ name: "starter", permissions: ["manage"] }),
    });
    expect(made.status).toBe(201);
    const key = (await made.json()) as { id: string; key: string };
    const res = await start({ name: "by-key" }, bearer(key.key));
    expect(res.status).toBe(201);
    const session = (await res.json()) as Session & { token: string };
    gateway.flushes = [];

    const revoked = await app.request(`/v2/keys/${key.id}`, {
      method: "DELETE",
      headers: personHeaders(),
    });
    expect(revoked.status).toBe(204);
    // The vault of the session that ended, by its id: its token stops
    // inside a connection that is already open too.
    expect(
      gateway.flushes.map((flush) => (flush as { body: unknown }).body),
    ).toContainEqual({ workspaceIds: [VAULT] });
    const read = await app.request(`/v2/agent-sessions/${session.id}`, {
      headers: personHeaders(),
    });
    expect(((await read.json()) as Session).status).toBe("ended");
    const own = await app.request("/v2/agent-sessions/me", {
      headers: bearer(session.token),
    });
    expect(own.status).toBe(401);
  });

  it("tells the gateway after a service is added or removed and after the end", async () => {
    const { session } = await started();
    const flushed = () => {
      const n = gateway.flushes.length;
      gateway.flushes = [];
      return n;
    };
    flushed();
    const path = `/v2/agent-sessions/${session.id}`;
    const added = await app.request(`${path}/services/${KEY_B}`, {
      method: "PUT",
      headers: personHeaders(),
    });
    expect(added.status).toBe(204);
    expect(flushed()).toBeGreaterThan(0);
    const removed = await app.request(`${path}/services/${KEY_B}`, {
      method: "DELETE",
      headers: personHeaders(),
    });
    expect(removed.status).toBe(204);
    expect(flushed()).toBeGreaterThan(0);
    const ended = await app.request(path, {
      method: "DELETE",
      headers: personHeaders(),
    });
    expect(ended.status).toBe(204);
    expect(flushed()).toBeGreaterThan(0);
    expect(JSON.stringify(gateway.flushes)).not.toContain("oc_agent_");
  });

  it("takes a key with manage, on a session any key started, and refuses a key without it", async () => {
    const manage = await makeKey(["manage"]);
    const other = await makeKey(["manage"], "other-manage");
    const approve = await makeKey(["approve"]);
    expect((await start({}, bearer(approve))).status).toBe(403);
    const res = await start({ name: "by-key" }, bearer(manage));
    expect(res.status).toBe(201);
    const session = (await res.json()) as Session;
    const path = `/v2/agent-sessions/${session.id}`;
    expect((await app.request(path, { headers: bearer(approve) })).status).toBe(
      403,
    );
    expect((await app.request(path, { headers: bearer(other) })).status).toBe(
      200,
    );
    const ended = await app.request(path, {
      method: "DELETE",
      headers: bearer(other),
    });
    expect(ended.status).toBe(204);
  });

  it("no key can be made with use: it is not a permission", async () => {
    for (const permissions of [["use"], ["use", "manage"]]) {
      const res = await app.request("/v2/keys", {
        method: "POST",
        headers: personHeaders(),
        body: JSON.stringify({ name: "no-use", permissions }),
      });
      expect(res.status).toBe(422);
    }
    expect(await db.managingKey.count({ where: { organizationId: ORG } })).toBe(
      0,
    );
  });

  describe("the session's own token", () => {
    it("reads itself and only the services it was given", async () => {
      const { token, session } = await started();
      // An old row naming a secret manager, left by an earlier build.
      await db.agentSessionAccess.create({
        data: {
          organizationId: ORG,
          sessionId: session.id,
          externalSourceId: SOURCE,
        },
      });
      const me = await app.request("/v2/agent-sessions/me", {
        headers: bearer(token),
      });
      expect(me.status).toBe(200);
      const self = (await me.json()) as Record<string, unknown>;
      expect(self).toMatchObject({
        id: session.id,
        vault: { id: VAULT, name: VAULT },
      });
      expect(Object.keys(self).sort()).toEqual([
        "approveUrl",
        "expiresAt",
        "gateway",
        "id",
        "name",
        "vault",
      ]);
      // Its own page in the dashboard, from the token's vault and session:
      // where a person answers a call the gateway holds.
      expect(self.approveUrl).toBe(await approvePage(session.id));

      const list = await app.request("/v2/agent-sessions/me/services", {
        headers: bearer(token),
      });
      expect(list.status).toBe(200);
      const text = await list.text();
      const page = JSON.parse(text) as { data: { id: string }[] };
      // KEY_B is in the vault and was not given. The old row naming a
      // secret manager is not a service.
      expect(page.data.map((s) => s.id)).toEqual([KEY_A]);
      expect(text).not.toContain(STORED);
      expect(text).not.toContain(SOURCE);
    });

    it("is refused on every route that is not its own", async () => {
      const { token } = await started();
      // The walk: every operation of the `/v2` document that asks for a
      // person or a key and does not take a session's own token. A route
      // added tomorrow is walked too, with no list here to forget it in.
      const { openApiDocumentText } = await import("./document.js");
      const document = JSON.parse(openApiDocumentText()) as {
        paths: Record<
          string,
          Record<string, { security?: Record<string, unknown>[] }>
        >;
      };
      const walked: string[] = [];
      const own: string[] = [];
      for (const [path, operations] of Object.entries(document.paths)) {
        for (const [method, operation] of Object.entries(operations)) {
          const ways = (operation.security ?? []).flatMap((way) =>
            Object.keys(way),
          );
          // No sign-in asked: not a route a token is judged on.
          if (ways.length === 0) continue;
          if (ways.includes("agentSessionBearer")) {
            own.push(`${method.toUpperCase()} ${path}`);
            continue;
          }
          const name = `${method.toUpperCase()} ${path}`;
          walked.push(name);
          const res = await app.request(path.replace(/\{[^}]+\}/g, "walked"), {
            method: method.toUpperCase(),
            headers: bearer(token),
          });
          // One answer on every route: the token is known, and it is not
          // let in. Never 401, which would say the token is not one.
          const body = (await res.json()) as { error?: { code?: string } };
          expect([res.status, body.error?.code], name).toEqual([
            403,
            "forbidden",
          ]);
        }
      }
      // The routes a session's token is taken on, by name. A new one is a
      // decision, so it is added here by hand.
      expect(own.sort()).toEqual([
        "DELETE /v2/agent-sessions/me",
        "DELETE /v2/agent-sessions/me/approvals/{id}",
        "GET /v2/agent-sessions/me",
        "GET /v2/agent-sessions/me/approvals",
        "GET /v2/agent-sessions/me/approvals/{id}",
        "GET /v2/agent-sessions/me/gateway-ca",
        "GET /v2/agent-sessions/me/services",
        "POST /v2/agent-sessions/me/check",
      ]);
      // The walk is not empty by accident.
      expect(walked.length).toBeGreaterThan(50);
      expect(walked).toContain("POST /v2/agent-sessions");
      expect(walked).toContain("GET /v2/keys");
      expect(
        await db.agentSession.count({ where: { organizationId: ORG } }),
      ).toBe(1);
    });

    it("refuses a person, a key and a made-up token on the session's routes", async () => {
      const key = await makeKey(["manage"]);
      for (const headers of [
        personHeaders(),
        bearer(key),
        bearer(`oc_agent_${"0".repeat(48)}`),
        { "content-type": "application/json" },
      ]) {
        for (const [method, path] of [
          ["GET", "/v2/agent-sessions/me"],
          ["GET", "/v2/agent-sessions/me/services"],
          ["GET", "/v2/agent-sessions/me/approvals"],
          ["GET", "/v2/agent-sessions/me/approvals/kept-1"],
          ["DELETE", "/v2/agent-sessions/me/approvals/kept-1"],
          ["GET", "/v2/agent-sessions/me/gateway-ca"],
          ["POST", "/v2/agent-sessions/me/check"],
          ["DELETE", "/v2/agent-sessions/me"],
        ] as const) {
          const res = await app.request(path, {
            method,
            headers,
            ...(method === "POST"
              ? {
                  body: JSON.stringify({
                    method: "GET",
                    url: "https://a.example.com/",
                  }),
                }
              : {}),
          });
          expect(res.status, `${method} ${path}`).toBe(401);
        }
      }
      expect(gateway.checks).toEqual([]);
      expect(gateway.heldAsks).toEqual([]);
      expect(gateway.outcomeAsks).toEqual([]);
      expect(gateway.cancelAsks).toEqual([]);
    });

    it("lists its own held calls field by field, and no other session's", async () => {
      const mine = await started({ name: "mine" });
      const theirs = await started({ name: "theirs" });
      const me = { id: mine.session.id, name: "mine" };
      gateway.held = () =>
        Response.json({
          requests: [
            heldRow("held-old", 1, me),
            heldRow("held-theirs", 2, {
              id: theirs.session.id,
              name: "theirs",
            }),
            heldRow("held-nobody", 3, null),
            {
              ...heldRow("held-new", 4, me),
              kept: true,
              state: "sending",
              sendFailure: "unreachable",
            },
            // A call the gateway could not keep: only its command is
            // approved, and the command itself is never answered here.
            {
              ...heldRow("held-only", 6, me),
              kept: true,
              command: "git push origin main-41",
              commandOnly: true,
            },
            // No command, so nothing of it can be command only.
            { ...heldRow("held-odd", 0, me), commandOnly: true },
            // A row the gateway names under another vault is not this one's.
            { ...heldRow("held-elsewhere", 5, me), workspaceId: OTHER_VAULT },
          ],
        });
      const res = await ownHeld(mine.token);
      expect(res.status).toBe(200);
      const text = await res.text();
      // Newest first, as the person's list. Of each row only what the
      // session sent itself, when it was made and runs out, and how it
      // stands. A row that says nothing of that is a held call that waits.
      expect(JSON.parse(text)).toEqual({
        data: [
          {
            id: "held-only",
            method: "POST",
            host: `${KEY_A}.example.com`,
            path: "/v1/refunds/held-only",
            createdAt: "2026-01-01T00:06:00Z",
            expiresAt: "2026-01-01T00:09:00Z",
            kept: true,
            commandOnly: true,
            hasCommand: true,
            state: "waiting",
          },
          {
            id: "held-new",
            method: "POST",
            host: `${KEY_A}.example.com`,
            path: "/v1/refunds/held-new",
            createdAt: "2026-01-01T00:04:00Z",
            expiresAt: "2026-01-01T00:07:00Z",
            kept: true,
            commandOnly: false,
            hasCommand: false,
            state: "sending",
          },
          {
            id: "held-old",
            method: "POST",
            host: `${KEY_A}.example.com`,
            path: "/v1/refunds/held-old",
            createdAt: "2026-01-01T00:01:00Z",
            expiresAt: "2026-01-01T00:04:00Z",
            kept: false,
            commandOnly: false,
            hasCommand: false,
            state: "waiting",
          },
          {
            id: "held-odd",
            method: "POST",
            host: `${KEY_A}.example.com`,
            path: "/v1/refunds/held-odd",
            createdAt: "2026-01-01T00:00:00Z",
            expiresAt: "2026-01-01T00:03:00Z",
            kept: false,
            commandOnly: false,
            hasCommand: false,
            state: "waiting",
          },
        ],
        nextCursor: null,
        approveUrl: await approvePage(mine.session.id),
      });
      for (const kept of [
        STORED,
        "summary-text-41",
        "Refund a payment",
        "refunds-app",
        "rule-of-the-vault",
        "theirs",
        theirs.session.id,
        "unreachable",
        "main-41",
      ]) {
        expect(text, kept).not.toContain(kept);
      }
      // Asked once, on the token's vault, in the session's own name.
      expect(gateway.heldAsks).toEqual([
        { vault: VAULT, session: mine.session.id },
      ]);
      // The other session reads its own, and only its own.
      const other = (await (await ownHeld(theirs.token)).json()) as {
        data: { id: string }[];
        approveUrl: string;
      };
      expect(other.data.map((row) => row.id)).toEqual(["held-theirs"]);
      expect(other.approveUrl).toBe(await approvePage(theirs.session.id));
    });

    it("answers an empty list with its page when nothing of its own waits", async () => {
      const { token, session } = await started();
      const res = await ownHeld(token);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        data: [],
        nextCursor: null,
        approveUrl: await approvePage(session.id),
      });
      expect(gateway.heldAsks).toEqual([{ vault: VAULT, session: session.id }]);
    });

    it("does not list a held call of its own that no answer can release", async () => {
      const { token, session } = await started({ services: [KEY_A] });
      // The call uses a service the session does not have: the same rule
      // as the person's list drops it.
      gateway.held = () =>
        Response.json({
          requests: [
            {
              ...heldRow("held-lost", 1, { id: session.id, name: "s" }),
              alwaysAllowTool: { serviceId: KEY_B, toolId: "refunds.create" },
            },
          ],
        });
      const res = await ownHeld(token);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { data: unknown[] }).data).toEqual([]);
    });

    it("a session the gateway finds stopped since its token was checked reads as gone on every call about its calls", async () => {
      const { token } = await started();
      // The gateway's own check of the named session on the vault.
      const refused = () => new Response("{}", { status: 403 });
      gateway.held = refused;
      gateway.outcome = refused;
      gateway.cancel = refused;
      for (const [name, res] of [
        ["list", await ownHeld(token)],
        ["outcome", await ownCall(token, "kept-1")],
        ["cancel", await cancelOwnCall(token, "kept-1")],
      ] as const) {
        expect(res.status, name).toBe(404);
        const error = await errorOf(res);
        expect([error.code, error.message], name).toEqual([
          "not_found",
          "This agent session is gone.",
        ]);
      }
    });

    it("answers 503, never an empty list or an outcome, when the gateway fails", async () => {
      const { token } = await started();
      const failures = [
        ["an error", () => new Response("{}", { status: 500 })],
        // What a cancel the gateway could not record answers: not cancelled.
        ["unavailable", () => new Response("{}", { status: 503 })],
        // The door refusing the api itself, never an answer about a call.
        ["a refused secret", () => new Response("{}", { status: 401 })],
        ["no answer", () => Response.error()],
        ["not its shape", () => Response.json({ held: [] })],
      ] as const;
      for (const [name, failure] of failures) {
        gateway.held = failure;
        gateway.outcome = failure;
        gateway.cancel = failure;
        for (const [route, res] of [
          ["list", await ownHeld(token)],
          ["outcome", await ownCall(token, "kept-1")],
          ["cancel", await cancelOwnCall(token, "kept-1")],
        ] as const) {
          expect(res.status, `${route}: ${name}`).toBe(503);
          // The error and nothing beside it: no rows and no state.
          const error = await errorOf(res);
          expect([error.code, error.message], name).toEqual([
            "unavailable",
            "The gateway did not answer. Try again.",
          ]);
        }
      }
      expect(gateway.heldAsks).toHaveLength(failures.length);
    });

    it("reads one of its calls with its outcome, field by field, and holds the read open as asked", async () => {
      const { token, session } = await started();
      const answer = {
        status: 201,
        headers: { "content-type": "application/json" },
        body: '{"refund":"re_1"}',
        bodyEncoding: "utf8",
        bodyKept: true,
      };
      keep("kept-1", session.id, {
        state: "answered",
        answer: { ...answer, upstream: "more" },
      });
      const res = await ownCall(token, "kept-1", "?wait=30");
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({
        id: "kept-1",
        state: "answered",
        method: "POST",
        host: `${KEY_A}.example.com`,
        path: "/v1/refunds/kept-1",
        createdAt: "2026-01-01T00:01:00Z",
        expiresAt: "2026-01-01T00:16:00Z",
        approveUrl: await approvePage(session.id),
        answer,
        readAgain: false,
      });
      for (const kept of [
        STORED,
        "Refund a payment",
        "rule-of-the-vault",
        "its-name",
        "upstream",
      ]) {
        expect(text, kept).not.toContain(kept);
      }
      // The vault and the session are the token's, and the wait is passed on.
      expect(gateway.outcomeAsks).toEqual([
        { id: "kept-1", vault: VAULT, session: session.id, wait: "30" },
      ]);
      // With no wait named, the read does not hold.
      await ownCall(token, "kept-1");
      expect(gateway.outcomeAsks[1]?.wait).toBe("0");
      // A read writes no audit row.
      expect(
        await db.auditLog.count({
          where: { organizationId: ORG, action: "update" },
        }),
      ).toBe(0);
    });

    it("carries an answer only for a call that was answered", async () => {
      const { token, session } = await started();
      const answer = {
        status: 200,
        headers: {},
        body: "",
        bodyEncoding: "utf8",
        bodyKept: false,
      };
      for (const state of [
        "waiting",
        "sending",
        "denied",
        "expired",
        "cancelled",
        "command_approved",
        "unknown",
      ]) {
        // Whatever the gateway sends with it.
        gateway.kept = [];
        keep("kept-1", session.id, { state, answer });
        const body = await outcomeOf(await ownCall(token, "kept-1"));
        expect([body.state, body.answer], state).toEqual([state, null]);
      }
    });

    it("says whether the same call sent again gets the answer again, as the gateway says it", async () => {
      const { token, session } = await started();
      const answer = {
        status: 200,
        headers: {},
        body: "listed",
        bodyEncoding: "utf8",
        bodyKept: true,
      };
      for (const readAgain of [true, false]) {
        gateway.kept = [];
        keep("kept-1", session.id, { state: "answered", answer, readAgain });
        const res = await ownCall(token, "kept-1");
        expect(res.status).toBe(200);
        expect((await outcomeOf(res)).readAgain).toBe(readAgain);
      }
    });

    it("an outcome that does not say whether it is read again is a failure, never a guess", async () => {
      const { token, session } = await started();
      keep("kept-1", session.id, { state: "answered", readAgain: undefined });
      const res = await ownCall(token, "kept-1");
      expect(res.status).toBe(503);
      // The error and nothing beside it: no `readAgain` either way.
      expect((await errorOf(res)).code).toBe("unavailable");
    });

    it("refuses a wait it does not hold for, and the gateway is not asked", async () => {
      const { token, session } = await started();
      keep("kept-1", session.id);
      for (const wait of ["31", "-1", "1.5", "soon"]) {
        const res = await ownCall(token, "kept-1", `?wait=${wait}`);
        expect(res.status, wait).toBe(422);
      }
      expect(gateway.outcomeAsks).toEqual([]);
    });

    it("another session's call, and another organization's, read as no call at all", async () => {
      const mine = await started({ name: "mine" });
      const theirs = await started({ name: "theirs" });
      const far = await started(
        { vaultId: OTHER_VAULT, services: [OTHER_KEY], name: "far" },
        personHeaders(OTHER_PERSON, OTHER_ORG),
      );
      keep("kept-theirs", theirs.session.id, {
        state: "answered",
        answer: {
          status: 200,
          headers: {},
          body: STORED,
          bodyEncoding: "utf8",
          bodyKept: true,
        },
      });
      keep("kept-far", far.session.id, { vault: OTHER_VAULT });

      const notFound = async (res: Response, name: string) => {
        expect(res.status, name).toBe(404);
        const text = await res.text();
        expect(errorIn(JSON.parse(text)), name).toMatchObject({
          code: "not_found",
          message: "No such call of this agent session.",
        });
        expect(text, name).not.toContain(STORED);
      };
      // The same answer as for a call that never was.
      for (const id of ["kept-theirs", "kept-far", "kept-never"]) {
        await notFound(await ownCall(mine.token, id), `read ${id}`);
        await notFound(await cancelOwnCall(mine.token, id), `cancel ${id}`);
      }
      // And from the other organization, about this one's.
      await notFound(await ownCall(far.token, "kept-theirs"), "far read");
      await notFound(await cancelOwnCall(far.token, "kept-theirs"), "far");
      // Every ask named the caller's own vault and session: nothing a
      // caller sends picks another.
      const own = { vault: VAULT, session: mine.session.id };
      const farOwn = { vault: OTHER_VAULT, session: far.session.id };
      expect(
        gateway.outcomeAsks.map(({ vault, session }) => ({ vault, session })),
      ).toEqual([own, own, own, farOwn]);
      expect(
        gateway.cancelAsks.map(({ vault, session }) => ({ vault, session })),
      ).toEqual([own, own, own, farOwn]);
      // Nothing was cancelled.
      expect(gateway.kept.map((call) => call.state)).toEqual([
        "answered",
        "waiting",
      ]);
      // Each still reads its own.
      expect((await ownCall(theirs.token, "kept-theirs")).status).toBe(200);
      expect((await ownCall(far.token, "kept-far")).status).toBe(200);
    });

    it("a gateway that answers another call than the one asked for is not passed on", async () => {
      const { token, session } = await started();
      keep("kept-other", session.id, { state: "answered" });
      gateway.outcome = (asked) => keptOutcome({ ...asked, id: "kept-other" });
      const res = await ownCall(token, "kept-1");
      expect(res.status).toBe(404);
    });

    it("cancels a waiting call of its own, again to the same answer, and leaves the record to the gateway", async () => {
      const { token, session } = await started();
      keep("kept-1", session.id);
      for (const round of [1, 2]) {
        const res = await cancelOwnCall(token, "kept-1");
        expect(res.status, String(round)).toBe(204);
        expect(await res.text()).toBe("");
      }
      expect(gateway.cancelAsks).toEqual([
        { id: "kept-1", vault: VAULT, session: session.id },
        { id: "kept-1", vault: VAULT, session: session.id },
      ]);
      expect(gateway.kept[0]?.state).toBe("cancelled");
      // The gateway writes the cancel's audit row, before it cancels. A row
      // from here would be a second one.
      expect(
        await db.auditLog.count({
          where: { organizationId: ORG, action: "update" },
        }),
      ).toBe(0);
    });

    it("drops the kept answer of a read that is read again, again to the same answer, and writes no audit row", async () => {
      const { token, session } = await started();
      keep("kept-1", session.id, {
        state: "answered",
        answer: {
          status: 200,
          headers: {},
          body: "listed",
          bodyEncoding: "utf8",
          bodyKept: true,
        },
        readAgain: true,
      });
      const auditRows = () =>
        db.auditLog.count({ where: { organizationId: ORG } });
      const before = await auditRows();
      for (const round of [1, 2]) {
        const res = await cancelOwnCall(token, "kept-1");
        expect(res.status, String(round)).toBe(204);
        expect(await res.text()).toBe("");
      }
      // It was sent and answered: it never reads as cancelled.
      const read = await ownCall(token, "kept-1");
      expect(await outcomeOf(read)).toMatchObject({
        state: "answered",
        readAgain: false,
      });
      // A drop changes nothing a person sees or decides: no row from here.
      expect(await auditRows()).toBe(before);
    });

    it("does not cancel a call that is being sent or settled another way: 409", async () => {
      const { token, session } = await started();
      for (const state of [
        "sending",
        "answered",
        "denied",
        "expired",
        "command_approved",
        "unknown",
      ]) {
        gateway.kept = [];
        keep("kept-1", session.id, { state });
        const res = await cancelOwnCall(token, "kept-1");
        expect(res.status, state).toBe(409);
        expect((await errorOf(res)).code, state).toBe("conflict");
        expect(gateway.kept[0]?.state, state).toBe(state);
      }
    });

    it("passes on the gateway's answer field by field and nothing more", async () => {
      const { token, session } = await started();
      gateway.answer = () =>
        Response.json({
          decision: "blocked",
          service: { id: KEY_B, kind: "secret", name: "leaks", value: STORED },
          reason: "This agent session does not have this service.",
          code: "not_in_session",
          agentId: "old-agent",
          vault: { id: VAULT },
          extra: "more",
        });
      const res = await app.request("/v2/agent-sessions/me/check", {
        method: "POST",
        headers: bearer(token),
        // A session, an organization or a vault in the body picks nothing.
        body: JSON.stringify({
          method: "get",
          url: `https://${KEY_B}.example.com/v1`,
          sessionId: "another",
          organizationId: OTHER_ORG,
        }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        decision: "blocked",
        service: { id: KEY_B },
        rule: null,
        reason: "This agent session does not have this service.",
        code: "not_in_session",
        url: null,
        app: null,
        approveUrl: null,
        accounts: [],
        anotherUrl: null,
      });
      expect(gateway.checks).toEqual([
        {
          organizationId: ORG,
          sessionId: session.id,
          method: "GET",
          url: `https://${KEY_B}.example.com/v1`,
        },
      ]);
    });

    it("passes on the service the call would name", async () => {
      const { token, session } = await started();
      gateway.answer = () =>
        Response.json({ decision: "allowed", reason: "ok" });
      const res = await app.request("/v2/agent-sessions/me/check", {
        method: "POST",
        headers: bearer(token),
        body: JSON.stringify({
          method: "GET",
          url: "https://github.com/acme/app.git/info/refs",
          serviceId: KEY_B,
        }),
      });
      expect(res.status).toBe(200);
      expect(gateway.checks).toEqual([
        {
          organizationId: ORG,
          sessionId: session.id,
          method: "GET",
          url: "https://github.com/acme/app.git/info/refs",
          serviceId: KEY_B,
        },
      ]);
      const empty = await app.request("/v2/agent-sessions/me/check", {
        method: "POST",
        headers: bearer(token),
        body: JSON.stringify({
          method: "GET",
          url: "https://github.com/",
          serviceId: "",
        }),
      });
      expect(empty.status).toBe(422);
    });

    it("checks by service: an app's own call, a host's root, and the link and app back", async () => {
      const { token, session } = await started();
      const link = "https://app.example.com/v/v1?add=gmail";
      gateway.answer = () =>
        Response.json({
          decision: "no_service",
          reason: "Nothing serves it.",
          url: link,
          app: { id: "gmail", name: "Gmail" },
        });
      const ask = (body: unknown) =>
        app.request("/v2/agent-sessions/me/check", {
          method: "POST",
          headers: bearer(token),
          body: JSON.stringify(body),
        });

      const byApp = await ask({ service: " Gmail " });
      expect(byApp.status).toBe(200);
      expect(await byApp.json()).toEqual({
        decision: "no_service",
        service: null,
        rule: null,
        reason: "Nothing serves it.",
        code: null,
        url: link,
        app: { id: "gmail", name: "Gmail" },
        approveUrl: null,
        accounts: [],
        anotherUrl: expect.stringMatching(
          new RegExp(`/v/[^/?]+\\?add=gmail&another=1&session=${session.id}$`),
        ),
      });
      expect(await ask({ service: "api.stripe.com:443" })).toHaveProperty(
        "status",
        200,
      );
      // An app whose every host has a `*` is asked about on one of them.
      expect(await ask({ service: "sentry" })).toHaveProperty("status", 200);
      expect(gateway.checks).toEqual([
        {
          organizationId: ORG,
          sessionId: session.id,
          method: "GET",
          url: expect.stringMatching(
            /^https:\/\/gmail\.googleapis\.com\/gmail\/v1\//,
          ),
        },
        {
          organizationId: ORG,
          sessionId: session.id,
          method: "GET",
          url: "https://api.stripe.com/",
        },
        {
          organizationId: ORG,
          sessionId: session.id,
          method: "GET",
          url: expect.stringMatching(/^https:\/\/x\.sentry\.io\//),
        },
      ]);

      // A name that is neither is refused, and the gateway is not asked.
      gateway.checks = [];
      const unknown = await ask({ service: "no-such-app" });
      expect(unknown.status).toBe(422);
      const refused = (await unknown.json()) as {
        error: { details: { field: string; message: string }[] };
      };
      expect(refused.error.details[0]?.field).toBe("service");
      expect(refused.error.details[0]?.message).toContain("no-such-app");
      expect((await ask({ service: "" })).status).toBe(422);
      expect(gateway.checks).toEqual([]);
    });

    it("names its own page for a call a person must approve, and for no other", async () => {
      const { token, session } = await started();
      const check = async (headers: Record<string, string> = {}) => {
        const res = await app.request("/v2/agent-sessions/me/check", {
          method: "POST",
          headers: { ...bearer(token), ...headers },
          body: JSON.stringify({
            method: "POST",
            url: `https://${KEY_A}.example.com/v1`,
          }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as { approveUrl: string | null };
      };

      // An address in the gateway's answer is not passed on, and neither is
      // one the caller names in its headers: the link is built here, from
      // the token's vault and session, on the dashboard's own address.
      gateway.answer = () =>
        Response.json({
          decision: "needs_approval",
          reason: "A person approves each call.",
          approveUrl: `https://elsewhere.example.com/v/${OTHER_VAULT}?session=another`,
        });
      const page = await approvePage(session.id);
      expect((await check()).approveUrl).toBe(page);
      expect(
        (
          await check({
            host: "elsewhere.example.com",
            "x-forwarded-host": "elsewhere.example.com",
            "x-forwarded-proto": "https",
          })
        ).approveUrl,
      ).toBe(page);

      for (const decision of [
        "allowed",
        "blocked",
        "no_service",
        "destination_refused",
      ]) {
        gateway.answer = () => Response.json({ decision, reason: "decided" });
        expect((await check()).approveUrl, decision).toBeNull();
      }
    });

    it("hands out its page on the dashboard's configured address", async () => {
      const { token, session } = await started();
      const before = process.env.APP_URL;
      process.env.APP_URL = "https://onecli.example.com";
      try {
        const me = await app.request("/v2/agent-sessions/me", {
          headers: bearer(token),
        });
        expect(((await me.json()) as { approveUrl: string }).approveUrl).toBe(
          `https://onecli.example.com/approve/${VAULT}/${session.id}`,
        );
      } finally {
        if (before === undefined) delete process.env.APP_URL;
        else process.env.APP_URL = before;
      }
    });

    it("reads the certificates it trusts, and says which it holds", async () => {
      const { logger } = await import("../logger.js");
      const { agentSessionGatewayCaSchema } =
        await import("./agent-sessions-me.js");
      const info = vi.spyOn(logger, "info");
      const { token, session } = await started();
      const read = (query = "") =>
        app.request(`/v2/agent-sessions/me/gateway-ca${query}`, {
          headers: bearer(token),
        });
      /** What the reads logged for the count of sessions left behind. */
      const reported = () =>
        info.mock.calls.flatMap(([fields]: unknown[]) =>
          typeof fields === "object" &&
          fields !== null &&
          "metric" in fields &&
          fields.metric === "session_gateway_ca"
            ? [fields]
            : [],
        );
      try {
        const res = await read();
        expect(res.status).toBe(200);
        const { pem, fingerprint } = agentSessionGatewayCaSchema.parse(
          await res.json(),
        );
        // The CA, and not the bridge the gateway's list starts with.
        expect(pem).toBe(NEW_CA);
        expect(reported()).toEqual([
          {
            metric: "session_gateway_ca",
            sessionId: session.id,
            held: undefined,
            current: false,
          },
        ]);

        const older = `sha256:${"0".repeat(64)}`;
        expect((await read(`?held=${older}`)).status).toBe(200);
        expect(reported()[1]).toMatchObject({ held: older, current: false });
        expect((await read(`?held=${fingerprint}`)).status).toBe(200);
        expect(reported()[2]).toMatchObject({
          held: fingerprint,
          current: true,
        });

        // Only a fingerprint reaches the log.
        expect((await read("?held=anything%0Aelse")).status).toBe(422);
        expect(reported()).toHaveLength(3);
      } finally {
        info.mockRestore();
      }
    });

    it("ends itself, and the token stops at once", async () => {
      const { token, session } = await started();
      gateway.flushes = [];
      const res = await app.request("/v2/agent-sessions/me", {
        method: "DELETE",
        headers: bearer(token),
      });
      expect(res.status).toBe(204);
      expect(gateway.flushes.length).toBeGreaterThan(0);
      const row = await db.agentSession.findUniqueOrThrow({
        where: { id: session.id },
      });
      expect(row.endedAt).not.toBeNull();
      const after = await app.request("/v2/agent-sessions/me", {
        headers: bearer(token),
      });
      expect(after.status).toBe(401);
      const audit = await db.auditLog.findMany({
        where: { organizationId: ORG, action: "delete" },
      });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        workspaceId: VAULT,
        // The session ended itself: no person is named.
        actorKind: "system",
        userId: null,
        userEmail: null,
        systemActor: "agent-session",
      });
      expect(JSON.stringify(audit)).not.toContain(token);
      // The person still reads it, ended.
      const read = await app.request(`/v2/agent-sessions/${session.id}`, {
        headers: personHeaders(),
      });
      expect(((await read.json()) as { status: string }).status).toBe("ended");
    });

    it("stops when a person ends the session", async () => {
      const { token, session } = await started();
      await app.request(`/v2/agent-sessions/${session.id}`, {
        method: "DELETE",
        headers: personHeaders(),
      });
      const res = await app.request("/v2/agent-sessions/me/services", {
        headers: bearer(token),
      });
      expect(res.status).toBe(401);
    });

    it("is told why it stopped, and a wrong secret or an unknown id is told nothing", async () => {
      const { token, session } = await started({ expiresIn: 3600 });
      const refusal = async (sent: string) => {
        const res = await app.request("/v2/agent-sessions/me", {
          headers: bearer(sent),
        });
        const body = (await res.json()) as {
          error: { code: string; message: string };
        };
        return [res.status, body.error.code, body.error.message];
      };
      const setStarter = (status: string) =>
        db.organizationMember.updateMany({
          where: { organizationId: ORG, userId: USER },
          data: { status },
        });
      const PLAIN = [401, "unauthenticated", "Invalid API key or token."];
      // The same id with another secret, and an id nobody has.
      const wrongSecret = `${token.slice(0, -4)}${token.endsWith("aaaa") ? "bbbb" : "aaaa"}`;
      const { makeCredential } = await import("../credentials.js");
      const unknown = makeCredential("agentSession").token;

      // Paused: the starter cannot use the vault now.
      await setStarter("suspended");
      expect(await refusal(token)).toEqual([
        401,
        "session_paused",
        "This agent session is paused: what started it cannot use its vault now. Nothing was sent. It works again when it can. Tell your person.",
      ]);
      expect(await refusal(wrongSecret)).toEqual(PLAIN);
      expect(await refusal(unknown)).toEqual(PLAIN);
      // Back by itself.
      await setStarter("active");
      expect(
        (
          await app.request("/v2/agent-sessions/me", {
            headers: bearer(token),
          })
        ).status,
      ).toBe(200);

      // Run out, then ended: over, whatever the starter.
      await db.agentSession.update({
        where: { id: session.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const OVER = [
        401,
        "session_over",
        "This agent session is over: it ended or ran out. Start a new one.",
      ];
      expect(await refusal(token)).toEqual(OVER);
      await db.agentSession.update({
        where: { id: session.id },
        data: { expiresAt: null, endedAt: new Date() },
      });
      await setStarter("suspended");
      expect(await refusal(token)).toEqual(OVER);
      expect(await refusal(wrongSecret)).toEqual(PLAIN);
    });
  });

  describe("an identity", () => {
    const VAULT_2 = `${P}vault-2`;
    /** A service of the second vault of ORG. */
    const VAULT_2_KEY = `${P}vault-2-key`;

    interface Read {
      status: number;
      json: Record<string, unknown>;
    }
    const call = async (
      headers: Record<string, string>,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<Read> => {
      const res = await app.request(`/v2${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return {
        status: res.status,
        json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
      };
    };
    const idsOf = (read: Read) =>
      (read.json.data as { id: string }[]).map((row) => row.id);

    /** A machine of a vault and one auth key, made through the API. */
    const vaultIdentity = async (name = "ci-runner", vaultId = VAULT) => {
      const made = await call(
        personHeaders(),
        "POST",
        `/vaults/${vaultId}/machines`,
        { name },
      );
      expect(made.status).toBe(201);
      const id = String(made.json.id);
      const key = await call(
        personHeaders(),
        "POST",
        `/machines/${id}/auth-keys`,
        { name: "first" },
      );
      expect(key.status).toBe(201);
      return {
        id,
        authKeyId: String(key.json.id),
        token: String(key.json.key),
      };
    };

    /** A device of USER and its device key, as `onecli login` signs one
     *  in: `manage` unless `useOnly`. */
    const device = async (name = "laptop", useOnly = false) => {
      const { signInDeviceInTx } =
        await import("../../services/device-service.js");
      const signedIn = await db.$transaction((tx) =>
        signInDeviceInTx(
          tx,
          {
            organizationId: ORG,
            userId: USER,
            deviceId: null,
            deviceName: name,
            agentKind: null,
            useOnly,
          },
          new Date(),
        ),
      );
      return {
        id: signedIn.device.id,
        authKeyId: signedIn.key.id,
        token: signedIn.token,
      };
    };

    const secondVault = async () => {
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      await db.workspace.create({
        data: {
          id: VAULT_2,
          name: VAULT_2,
          slug: VAULT_2,
          organizationId: ORG,
          accessProfile: vaultAccessProfileCreate(ORG),
        },
      });
      await db.secret.create({
        data: {
          id: VAULT_2_KEY,
          name: VAULT_2_KEY,
          type: "generic",
          encryptedValue: STORED,
          hostPattern: `${VAULT_2_KEY}.example.com`,
          scope: "workspace",
          workspaceId: VAULT_2,
          organizationId: ORG,
        },
      });
    };

    const own = (token: string) =>
      app.request("/v2/agent-sessions/me", { headers: bearer(token) });

    it("a vault's identity starts on its vault without naming it, and the row names no person", async () => {
      const identity = await vaultIdentity();
      const res = await call(
        bearer(identity.token),
        "POST",
        "/agent-sessions",
        {
          services: [KEY_A],
          name: "nightly",
        },
      );
      expect(res.status).toBe(201);
      expect(res.json).toMatchObject({
        name: "nightly",
        vaultId: VAULT,
        status: "live",
        startedBy: {
          via: "identity",
          person: null,
          keyName: null,
          yourKey: null,
          identity: {
            id: identity.id,
            name: "ci-runner",
            kind: "machine",
            paused: false,
            deleted: false,
          },
        },
      });
      expect(String(res.json.token)).toMatch(/^oc_agent_/);
      expect(
        await db.agentSession.findUniqueOrThrow({
          where: { id: String(res.json.id) },
          select: {
            startedVia: true,
            startedByUserId: true,
            startedByKeyId: true,
            startedByIdentityId: true,
            startedByAuthKeyId: true,
          },
        }),
      ).toEqual({
        startedVia: "identity",
        startedByUserId: null,
        startedByKeyId: null,
        startedByIdentityId: identity.id,
        startedByAuthKeyId: identity.authKeyId,
      });
      const [row] = await db.auditLog.findMany({
        where: { organizationId: ORG, resource: "agent-session" },
      });
      expect(row).toMatchObject({
        action: "create",
        actorKind: "identity",
        identityId: identity.id,
        userId: null,
        userEmail: null,
        workspaceId: VAULT,
        metadata: {
          sessionId: res.json.id,
          via: "identity",
          viaAuthKeyId: identity.authKeyId,
        },
      });
      expect(JSON.stringify(row)).not.toContain(String(res.json.token));
      // The session works at once.
      expect((await own(String(res.json.token))).status).toBe(200);
    });

    it("a device's session reads its held calls in its own name", async () => {
      const laptop = await device();
      const res = await call(bearer(laptop.token), "POST", "/agent-sessions", {
        vaultId: VAULT,
        services: [KEY_A],
      });
      expect(res.status).toBe(201);
      const id = String(res.json.id);
      // The row names the device, not a person: the person is the device's.
      expect(
        await db.agentSession.findUniqueOrThrow({
          where: { id },
          select: { startedByIdentityId: true },
        }),
      ).toEqual({ startedByIdentityId: laptop.id });
      gateway.held = () =>
        Response.json({
          requests: [heldRow("held-device", 1, { id, name: "laptop" })],
        });
      const held = await ownHeld(String(res.json.token));
      expect(held.status).toBe(200);
      expect(await held.json()).toEqual({
        data: [
          {
            id: "held-device",
            method: "POST",
            host: `${KEY_A}.example.com`,
            path: "/v1/refunds/held-device",
            createdAt: "2026-01-01T00:01:00Z",
            expiresAt: "2026-01-01T00:04:00Z",
            kept: false,
            commandOnly: false,
            hasCommand: false,
            state: "waiting",
          },
        ],
        nextCursor: null,
        approveUrl: await approvePage(id),
      });
      expect(gateway.heldAsks).toEqual([{ vault: VAULT, session: id }]);
    });

    it("a machine's session reads, collects and cancels its own calls, with no person to ask in", async () => {
      const identity = await vaultIdentity();
      const res = await call(
        bearer(identity.token),
        "POST",
        "/agent-sessions",
        { services: [KEY_A] },
      );
      expect(res.status).toBe(201);
      const token = String(res.json.token);
      const id = String(res.json.id);
      gateway.held = () =>
        Response.json({
          requests: [
            { ...heldRow("kept-machine", 1, { id, name: "m" }), kept: true },
          ],
        });
      keep("kept-machine", id);
      const held = await ownHeld(token);
      expect(held.status).toBe(200);
      expect((await heldOf(held)).data).toMatchObject([
        { id: "kept-machine", kept: true, state: "waiting" },
      ]);
      const read = await ownCall(token, "kept-machine");
      expect(read.status).toBe(200);
      expect((await outcomeOf(read)).state).toBe("waiting");
      expect((await cancelOwnCall(token, "kept-machine")).status).toBe(204);
      // Every door was asked in the session's name.
      const asked = { vault: VAULT, session: id };
      expect(gateway.heldAsks).toEqual([asked]);
      expect(gateway.outcomeAsks).toMatchObject([asked]);
      expect(gateway.cancelAsks).toMatchObject([asked]);
    });

    it("a vault's identity may name its own vault and no other: any other is not found", async () => {
      await secondVault();
      const identity = await vaultIdentity();
      const named = await call(
        bearer(identity.token),
        "POST",
        "/agent-sessions",
        {
          vaultId: VAULT,
          services: "all",
        },
      );
      expect(named.status).toBe(201);
      const byName = await call(
        bearer(identity.token),
        "POST",
        "/agent-sessions",
        { vaultName: VAULT, services: [] },
      );
      expect(byName.status).toBe(201);
      for (const body of [
        { vaultId: VAULT_2, services: [] },
        { vaultName: VAULT_2, services: [] },
        { vaultId: OTHER_VAULT, services: [] },
        { vaultId: "no-such-vault", services: [] },
      ]) {
        const res = await call(
          bearer(identity.token),
          "POST",
          "/agent-sessions",
          body,
        );
        expect([body, res.status]).toEqual([body, 404]);
      }
      // A service of another vault is not found either, in its own
      // organization or in another, and nothing starts.
      for (const service of [VAULT_2_KEY, OTHER_KEY]) {
        const foreign = await call(
          bearer(identity.token),
          "POST",
          "/agent-sessions",
          { services: [service] },
        );
        expect([service, foreign.status]).toEqual([service, 404]);
      }
      expect(
        await db.agentSession.count({ where: { organizationId: ORG } }),
      ).toBe(2);
      // Nor is one added to a session it has.
      const path = `/agent-sessions/${named.json.id}/services`;
      for (const service of [VAULT_2_KEY, OTHER_KEY]) {
        const added = await call(
          bearer(identity.token),
          "PUT",
          `${path}/${service}`,
        );
        expect([service, added.status]).toEqual([service, 404]);
      }
      expect(
        await db.agentSessionAccess.count({
          where: { secretId: { in: [VAULT_2_KEY, OTHER_KEY] } },
        }),
      ).toBe(0);
    });

    it("is the identity through any of its auth keys: a second key reads, changes and ends what the first started", async () => {
      const identity = await vaultIdentity();
      const mine = await call(
        bearer(identity.token),
        "POST",
        "/agent-sessions",
        { services: [KEY_A], name: "mine" },
      );
      const second = await call(
        personHeaders(),
        "POST",
        `/machines/${identity.id}/auth-keys`,
        { name: "second" },
      );
      expect(second.status).toBe(201);
      const headers = bearer(String(second.json.key));
      const path = `/agent-sessions/${mine.json.id}`;

      expect(idsOf(await call(headers, "GET", "/agent-sessions"))).toEqual([
        mine.json.id,
      ]);
      expect((await call(headers, "GET", path)).status).toBe(200);
      const renamed = await call(headers, "PATCH", path, { name: "renamed" });
      expect([renamed.status, renamed.json.name]).toEqual([200, "renamed"]);
      expect(
        (await call(headers, "PUT", `${path}/services/${KEY_B}`)).status,
      ).toBe(204);
      expect((await call(headers, "DELETE", path)).status).toBe(204);
      expect((await call(headers, "GET", path)).json.status).toBe("ended");
    });

    it.each([
      {
        who: "a vault's identity",
        starters: async () => ({
          me: await vaultIdentity(),
          other: await vaultIdentity("other"),
        }),
        body: {},
      },
      {
        who: "a use-only device",
        starters: async () => ({
          me: await device("laptop", true),
          // Another device of the same person.
          other: await device("desktop", true),
        }),
        body: { vaultId: VAULT },
      },
    ])(
      "$who sees, changes and ends only the sessions it started: not its person's, not another identity's",
      async ({ starters, body }) => {
        const { me, other } = await starters();
        // A person started this one themselves.
        const byPerson = await started({ name: "by-person" });
        const startedBy = async (token: string, name: string) => {
          const res = await call(bearer(token), "POST", "/agent-sessions", {
            ...body,
            services: [KEY_A],
            name,
          });
          expect(res.status).toBe(201);
          return String(res.json.id);
        };
        const byOther = await startedBy(other.token, "by-other");
        const mine = await startedBy(me.token, "mine");
        const headers = bearer(me.token);

        expect(idsOf(await call(headers, "GET", "/agent-sessions"))).toEqual([
          mine,
        ]);
        for (const id of [byPerson.session.id, byOther]) {
          const path = `/agent-sessions/${id}`;
          const answers = [
            await call(headers, "GET", path),
            await call(headers, "PATCH", path, { name: "taken-over" }),
            await call(headers, "DELETE", path),
            await call(headers, "PUT", `${path}/services/${KEY_B}`),
            await call(headers, "DELETE", `${path}/services/${KEY_A}`),
          ];
          expect([id, ...answers.map((answer) => answer.status)]).toEqual([
            id,
            404,
            404,
            404,
            404,
            404,
          ]);
        }
        // Nothing of theirs moved: still live, still named, still one service.
        expect(
          await db.agentSession.findMany({
            where: { id: { in: [byPerson.session.id, byOther] } },
            select: {
              name: true,
              endedAt: true,
              _count: { select: { access: true } },
            },
            orderBy: { name: "asc" },
          }),
        ).toEqual([
          { name: "by-other", endedAt: null, _count: { access: 1 } },
          { name: "by-person", endedAt: null, _count: { access: 1 } },
        ]);
        expect(
          (await call(headers, "DELETE", `/agent-sessions/${mine}`)).status,
        ).toBe(204);
        // A person still reads and ends a session an identity started.
        const theirs = `/agent-sessions/${byOther}`;
        expect((await call(personHeaders(), "GET", theirs)).status).toBe(200);
        expect((await call(personHeaders(), "DELETE", theirs)).status).toBe(
          204,
        );
      },
    );

    it("a device must name a vault, reaches what its person can use, and its session is the device's", async () => {
      const laptop = await device();
      const neither = await call(
        bearer(laptop.token),
        "POST",
        "/agent-sessions",
        {
          services: [KEY_A],
        },
      );
      expect(neither.status).toBe(422);
      expect(
        (neither.json.error as { details: { field: string }[] }).details[0],
      ).toMatchObject({ field: "vaultId" });
      // A person who names none gets the same answer, as before.
      const person = await call(personHeaders(), "POST", "/agent-sessions", {
        services: [KEY_A],
      });
      expect([person.status, person.json.error]).toEqual([
        422,
        neither.json.error,
      ]);

      const res = await call(bearer(laptop.token), "POST", "/agent-sessions", {
        vaultId: VAULT,
        services: [KEY_A],
      });
      expect(res.status).toBe(201);
      expect(res.json.startedBy).toEqual({
        via: "identity",
        person: `${USER}@example.com`,
        keyName: null,
        yourKey: null,
        mcpApp: null,
        identity: {
          id: laptop.id,
          name: "laptop",
          kind: "device",
          paused: false,
          deleted: false,
        },
      });
      // The row says the device started it, through its device key.
      expect(
        await db.agentSession.findUniqueOrThrow({
          where: { id: String(res.json.id) },
          select: {
            startedVia: true,
            startedByIdentityId: true,
            startedByAuthKeyId: true,
          },
        }),
      ).toEqual({
        startedVia: "identity",
        startedByIdentityId: laptop.id,
        startedByAuthKeyId: laptop.authKeyId,
      });
      const [audit] = await db.auditLog.findMany({
        where: {
          organizationId: ORG,
          resource: "agent-session",
          action: "create",
        },
      });
      expect(audit?.metadata).toMatchObject({
        sessionId: res.json.id,
        viaDeviceKeyId: laptop.authKeyId,
      });
      expect(JSON.stringify(audit)).not.toContain(laptop.token);
      // Another organization's vault is not found.
      const far = await call(bearer(laptop.token), "POST", "/agent-sessions", {
        vaultId: OTHER_VAULT,
        services: [],
      });
      expect(far.status).toBe(404);
    });

    it("changes and ends what it started, and its audit rows name the identity and no person", async () => {
      const identity = await vaultIdentity();
      const mine = await call(
        bearer(identity.token),
        "POST",
        "/agent-sessions",
        {
          services: [KEY_A],
          name: "mine",
        },
      );
      const mineId = String(mine.json.id);
      const headers = bearer(identity.token);

      // Its own: read, renamed, moved, given and taken a service, ended.
      const path = `/agent-sessions/${mineId}`;
      expect((await call(headers, "GET", path)).json.name).toBe("mine");
      const changed = await call(headers, "PATCH", path, {
        name: "renamed",
        expiresIn: 7200,
      });
      expect([changed.status, changed.json.name]).toEqual([200, "renamed"]);
      expect(
        (await call(headers, "PUT", `${path}/services/${KEY_B}`)).status,
      ).toBe(204);
      expect(
        (await call(headers, "DELETE", `${path}/services/${KEY_A}`)).status,
      ).toBe(204);
      const read = await call(headers, "GET", path);
      expect((read.json.services as { id: string }[]).map((s) => s.id)).toEqual(
        [KEY_B],
      );
      expect((await call(headers, "DELETE", path)).status).toBe(204);
      expect((await call(headers, "GET", path)).json.status).toBe("ended");

      // Every row of its writes names the identity and no person.
      const rows = await db.auditLog.findMany({
        where: {
          organizationId: ORG,
          resource: "agent-session",
          identityId: identity.id,
        },
        select: { action: true, actorKind: true, userId: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      expect(rows.map((row) => row.action)).toEqual([
        "create",
        "update",
        "update",
        "update",
        "delete",
      ]);
      expect(
        rows.every(
          (row) => row.actorKind === "identity" && row.userId === null,
        ),
      ).toBe(true);
    });

    it("cannot send an Idempotency-Key with a start", async () => {
      const identity = await vaultIdentity();
      const res = await call(
        { ...bearer(identity.token), "idempotency-key": "never-stored-2" },
        "POST",
        "/agent-sessions",
        { services: [KEY_A] },
      );
      expect(res.status).toBe(400);
      expect(
        await db.agentSession.count({ where: { organizationId: ORG } }),
      ).toBe(0);
    });

    it("its session is not tied to its auth key: the key's end does not cap it, and its revoke does not end it", async () => {
      const identity = await vaultIdentity();
      const keyEnd = new Date(Date.now() + 10 * 60 * 1000);
      await db.identityAuthKey.update({
        where: { id: identity.authKeyId },
        data: { expiresAt: keyEnd },
      });
      const res = await call(
        bearer(identity.token),
        "POST",
        "/agent-sessions",
        {
          services: [KEY_A],
          expiresIn: 3600,
        },
      );
      expect(res.status).toBe(201);
      expect(new Date(String(res.json.expiresAt)).getTime()).toBeGreaterThan(
        keyEnd.getTime() + 40 * 60 * 1000,
      );
      const never = await call(
        bearer(identity.token),
        "POST",
        "/agent-sessions",
        {
          services: [KEY_A],
          noExpiry: true,
        },
      );
      expect([never.status, never.json.expiresAt]).toEqual([201, null]);

      expect(
        (
          await call(
            personHeaders(),
            "DELETE",
            `/machines/${identity.id}/auth-keys/${identity.authKeyId}`,
          )
        ).status,
      ).toBe(204);
      expect(
        (await call(bearer(identity.token), "GET", "/agent-sessions")).status,
      ).toBe(401);
      expect((await own(String(res.json.token))).status).toBe(200);
      expect((await own(String(never.json.token))).status).toBe(200);
    });

    it("paused: its sessions are paused and come back with the same token. Deleted: they are over", async () => {
      const identity = await vaultIdentity();
      const res = await call(
        bearer(identity.token),
        "POST",
        "/agent-sessions",
        {
          services: [KEY_A],
        },
      );
      const token = String(res.json.token);
      const byPerson = await started({ name: "by-person" });
      const codeOf = async (sent: string) => {
        const answer = await own(sent);
        if (answer.status === 200) return "works";
        return ((await answer.json()) as { error: { code: string } }).error
          .code;
      };
      const path = `/agent-sessions/${res.json.id}`;

      await call(personHeaders(), "PATCH", `/machines/${identity.id}`, {
        paused: true,
      });
      expect(await codeOf(token)).toBe("session_paused");
      const paused = await call(personHeaders(), "GET", path);
      expect(paused.json).toMatchObject({
        status: "paused",
        startedBy: { identity: { paused: true, deleted: false } },
      });
      // A person's session on the same vault is untouched.
      expect(await codeOf(byPerson.token)).toBe("works");
      const list = await call(personHeaders(), "GET", "/agent-sessions");
      expect(
        (list.json.data as { name: string; status: string }[])
          .map((row) => [row.name, row.status])
          .sort(),
      ).toEqual(
        [
          ["by-person", "live"],
          [res.json.name, "paused"],
        ].sort(),
      );

      await call(personHeaders(), "PATCH", `/machines/${identity.id}`, {
        paused: false,
      });
      expect(await codeOf(token)).toBe("works");

      expect(
        (await call(personHeaders(), "DELETE", `/machines/${identity.id}`))
          .status,
      ).toBe(204);
      expect(await codeOf(token)).toBe("session_over");
      const over = await call(personHeaders(), "GET", path);
      expect(over.json).toMatchObject({
        status: "ended",
        startedBy: {
          via: "identity",
          identity: { id: identity.id, name: "ci-runner", deleted: true },
        },
      });
      expect(await codeOf(byPerson.token)).toBe("works");
    });

    it("a device key that may manage sees and ends its person's sessions too, as its person", async () => {
      const laptop = await device();
      const byPerson = await started({ name: "by-person" });
      const headers = bearer(laptop.token);
      expect(idsOf(await call(headers, "GET", "/agent-sessions"))).toEqual([
        byPerson.session.id,
      ]);
      const path = `/agent-sessions/${byPerson.session.id}`;
      expect((await call(headers, "GET", path)).status).toBe(200);
      expect((await call(headers, "DELETE", path)).status).toBe(204);
    });

    it("a device's session follows its person: paused while they cannot use the vault", async () => {
      const laptop = await device();
      const res = await call(bearer(laptop.token), "POST", "/agent-sessions", {
        vaultId: VAULT,
        services: [KEY_A],
      });
      const token = String(res.json.token);
      expect((await own(token)).status).toBe(200);
      await db.organizationMember.updateMany({
        where: { organizationId: ORG, userId: USER },
        data: { status: "suspended" },
      });
      const stopped = await own(token);
      expect(
        ((await stopped.json()) as { error: { code: string } }).error.code,
      ).toBe("session_paused");
      // Its device key is refused like a wrong one meanwhile.
      expect(
        (await call(bearer(laptop.token), "GET", "/agent-sessions")).status,
      ).toBe(401);
      await db.organizationMember.updateMany({
        where: { organizationId: ORG, userId: USER },
        data: { status: "active" },
      });
      expect((await own(token)).status).toBe(200);
    });

    it("a person lists the sessions one identity started with ?identity=, and one they cannot reach is not found", async () => {
      const identity = await vaultIdentity();
      const other = await vaultIdentity("other");
      await started({ name: "by-person" });
      const mine = await call(
        bearer(identity.token),
        "POST",
        "/agent-sessions",
        {
          services: [KEY_A],
        },
      );
      await call(bearer(other.token), "POST", "/agent-sessions", {
        services: [KEY_A],
      });
      const list = await call(
        personHeaders(),
        "GET",
        `/agent-sessions?identity=${identity.id}`,
      );
      expect(idsOf(list)).toEqual([mine.json.id]);

      const theirs = await db.identity.create({
        data: { organizationId: OTHER_ORG, vaultId: OTHER_VAULT, name: "far" },
        select: { id: true },
      });
      for (const id of [theirs.id, "no-such-identity"]) {
        expect(
          (await call(personHeaders(), "GET", `/agent-sessions?identity=${id}`))
            .status,
        ).toBe(404);
      }
      // An identity may filter by itself and by no other.
      expect(
        idsOf(
          await call(
            bearer(identity.token),
            "GET",
            `/agent-sessions?identity=${identity.id}`,
          ),
        ),
      ).toEqual([mine.json.id]);
      expect(
        (
          await call(
            bearer(identity.token),
            "GET",
            `/agent-sessions?identity=${other.id}`,
          )
        ).status,
      ).toBe(404);
    });

    it("reads the vaults it reaches, with their services and sources, and is shown no people", async () => {
      await secondVault();
      const identity = await vaultIdentity();
      const laptop = await device("laptop", true);
      const headers = bearer(identity.token);

      const list = await call(headers, "GET", "/vaults");
      expect(list.status).toBe(200);
      expect(list.json.data).toEqual([
        expect.objectContaining({
          id: VAULT,
          members: [],
          memberCount: 0,
          canManage: false,
          createdByYou: false,
        }),
      ]);
      const one = await call(headers, "GET", `/vaults/${VAULT}`);
      expect(one.json).toMatchObject({
        id: VAULT,
        members: [],
        memberCount: 0,
      });
      const services = await call(headers, "GET", `/vaults/${VAULT}/services`);
      expect(idsOf(services).sort()).toEqual([KEY_A, KEY_B].sort());
      expect(JSON.stringify(services.json)).not.toContain(STORED);
      const sources = await call(headers, "GET", `/vaults/${VAULT}/sources`);
      expect(idsOf(sources).sort()).toEqual([KEYS_ONLY_SOURCE, SOURCE].sort());
      expect(
        (await call(headers, "GET", `/vaults/${VAULT}/services?deleted=true`))
          .status,
      ).toBe(403);

      // Any other vault is not found, whichever of the four reads asks.
      for (const vault of [VAULT_2, OTHER_VAULT]) {
        for (const tail of ["", "/services", "/sources"]) {
          const res = await call(headers, "GET", `/vaults/${vault}${tail}`);
          expect([vault, tail, res.status]).toEqual([vault, tail, 404]);
        }
      }
      // It changes no vault.
      for (const [method, path, body] of [
        ["POST", "/vaults", { name: "mine" }],
        ["PATCH", `/vaults/${VAULT}`, { name: "renamed" }],
        ["DELETE", `/vaults/${VAULT}`, undefined],
        ["POST", `/vaults/${VAULT}/services`, { kind: "api_key", name: "x" }],
        ["GET", `/services/${KEY_A}`, undefined],
      ] as const) {
        const res = await call(headers, method, path, body);
        expect([method, path, res.status]).toEqual([method, path, 403]);
      }

      // A use-only device reaches every vault its person can use, and is
      // shown no people either.
      const reached = await call(bearer(laptop.token), "GET", "/vaults");
      expect(idsOf(reached).sort()).toEqual([VAULT, VAULT_2].sort());
      expect(
        (reached.json.data as { memberCount: number }[]).every(
          (vault) => vault.memberCount === 0,
        ),
      ).toBe(true);
      expect(
        (await call(bearer(laptop.token), "GET", `/vaults/${OTHER_VAULT}`))
          .status,
      ).toBe(404);
    });

    it("a start against that identity's delete at once: no live session of a deleted identity is left", async () => {
      const identity = await vaultIdentity();
      // The start holds its identity, then waits for the organization's
      // lock, held here. The delete comes while the start is still open:
      // it must wait for the start, behind the identity's row, and end
      // what it started.
      const [startedByIdentity, deleted] = await crossUnder(
        (tx) =>
          tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-session-limit:${ORG}`}))`,
        [
          async () =>
            app.request("/v2/agent-sessions", {
              method: "POST",
              headers: bearer(identity.token),
              body: JSON.stringify({ services: [KEY_A], name: "crossing" }),
            }),
          async () =>
            app.request(`/v2/machines/${identity.id}`, {
              method: "DELETE",
              headers: personHeaders(),
            }),
        ],
      );
      expect(deleted!.status).toBe(204);
      expect(startedByIdentity!.status).toBe(201);
      const session = (await startedByIdentity!.json()) as {
        id: string;
        token: string;
      };
      expect(
        (await db.agentSession.findUniqueOrThrow({ where: { id: session.id } }))
          .endedAt,
      ).toBeInstanceOf(Date);
      expect((await own(session.token)).status).toBe(401);
      // The other order: a start after the delete starts nothing.
      expect(
        (
          await call(bearer(identity.token), "POST", "/agent-sessions", {
            services: [KEY_A],
          })
        ).status,
      ).toBe(401);
      expect(
        await db.agentSession.count({
          where: { startedByIdentityId: identity.id, endedAt: null },
        }),
      ).toBe(0);
    });

    // A start the route let in, whose identity is paused or whose auth key
    // is revoked before the start holds them: the start answers what the
    // route answers that key now, and starts nothing.
    it.each([
      {
        what: "paused",
        change: (
          tx: Parameters<Parameters<Db["$transaction"]>[0]>[0],
          identity: { id: string },
        ) =>
          tx.identity.update({
            where: { id: identity.id },
            data: { disabledAt: new Date() },
          }),
        status: 403,
        issue: "identity_paused",
      },
      {
        what: "its auth key revoked",
        change: (
          tx: Parameters<Parameters<Db["$transaction"]>[0]>[0],
          identity: { id: string },
        ) =>
          tx.identityAuthKey.updateMany({
            where: { identityId: identity.id },
            data: { revokedAt: new Date() },
          }),
        status: 401,
        issue: undefined,
      },
    ])(
      "a start that crosses its identity being $what answers as the route would",
      async ({ change, status, issue }) => {
        const identity = await vaultIdentity();
        const [res] = await crossUnder(
          (tx) => change(tx, identity),
          [
            async () =>
              app.request("/v2/agent-sessions", {
                method: "POST",
                headers: bearer(identity.token),
                body: JSON.stringify({ services: [KEY_A], name: "crossing" }),
              }),
          ],
        );
        expect(res!.status).toBe(status);
        const body = (await res!.json()) as {
          error: { code: string; details: { issue: string }[] };
        };
        expect(body.error.details[0]?.issue).toBe(issue);
        expect(
          await db.agentSession.count({
            where: { startedByIdentityId: identity.id },
          }),
        ).toBe(0);
      },
    );
  });
});
