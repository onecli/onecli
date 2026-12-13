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
} = { checks: [], flushes: [], answer: () => new Response("{}") };

const personHeaders = (who = PERSON, org = ORG) => ({
  authorization: who,
  "x-organization-id": org,
  "content-type": "application/json",
});
const bearer = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});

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
): Promise<Started> => {
  const res = await start(given);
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
        gateway.flushes.push({ url, body });
        return new Response("{}", { status: 200 });
      }),
    );
    ({ db, release } = await useOwnPool(PROOF_URL ?? "", POOL));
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
        sessionFreshness: {
          // A second ago, never this instant: the check takes its own
          // "now" before it asks, so an answer made after it reads as a
          // time in the future and the key is refused (seen once in a
          // few thousand calls).
          lastConfirmedAt: async () => new Date(Date.now() - 1_000),
          confirm: async () => "unsupported",
        },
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
    // A source a session cannot list: it is read through keys only.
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

  it("refuses to give a session a source it cannot list, at the start and on a running session, and writes nothing", async () => {
    const refusal = {
      code: "validation_failed",
      message:
        "1Password is used through keys that point at it, so an agent session cannot list it.",
      details: [
        {
          field: "sources",
          issue: "source_not_listable",
          message:
            "1Password is used through keys that point at it, so an agent session cannot list it.",
        },
      ],
    };
    const rows = () =>
      Promise.all([
        db.agentSession.count({ where: { organizationId: ORG } }),
        db.agentSessionAccess.count({ where: { organizationId: ORG } }),
        db.auditLog.count({ where: { organizationId: ORG } }),
      ]);
    const before = await rows();
    // The start, alone and beside one a session can list.
    for (const sourceIds of [[KEYS_ONLY_SOURCE], [SOURCE, KEYS_ONLY_SOURCE]]) {
      const res = await start({ name: "keys-only", sourceIds });
      expect(res.status).toBe(422);
      expect(
        ((await res.json()) as { error: Record<string, unknown> }).error,
      ).toMatchObject(refusal);
    }
    expect(await rows()).toEqual(before);

    // A running session: the same answer, and its list is as it was.
    const running = await started({ name: "keys-only-running" });
    const after = await rows();
    const added = await app.request(
      `/v2/agent-sessions/${running.session.id}/services/${KEYS_ONLY_SOURCE}`,
      { method: "PUT", headers: personHeaders() },
    );
    expect(added.status).toBe(422);
    expect(
      ((await added.json()) as { error: Record<string, unknown> }).error,
    ).toMatchObject(refusal);
    expect(await rows()).toEqual(after);
    // The one it can list is added.
    const listable = await app.request(
      `/v2/agent-sessions/${running.session.id}/services/${SOURCE}`,
      { method: "PUT", headers: personHeaders() },
    );
    expect(listable.status).toBeLessThan(300);
    expect(
      await db.agentSessionAccess.count({
        where: { sessionId: running.session.id, externalSourceId: SOURCE },
      }),
    ).toBe(1);
  });

  it("a session that already lists such a source still reads it", async () => {
    // What the upgrade leaves: the migration gave every running session
    // every source of its vault. No write here makes this row.
    const upgraded = await started({ name: "upgraded" });
    await db.agentSessionAccess.create({
      data: {
        organizationId: ORG,
        sessionId: upgraded.session.id,
        externalSourceId: KEYS_ONLY_SOURCE,
      },
    });
    const read = await app.request(
      `/v2/agent-sessions/${upgraded.session.id}`,
      { headers: personHeaders() },
    );
    expect(read.status).toBe(200);
    const body = (await read.json()) as { services: { id: string }[] };
    expect(body.services.map((s) => s.id).sort()).toEqual(
      [KEY_A, KEYS_ONLY_SOURCE].sort(),
    );
  });

  it("starts a session, shows the token once and stores only its hash", async () => {
    const res = await start({ name: "ci", sourceIds: [SOURCE] });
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
    expect(body.services.map((s) => s.id).sort()).toEqual(
      [KEY_A, SOURCE].sort(),
    );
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

  it("says which 409 it is, and frees an ended session's name at once", async () => {
    const first = await started({ name: "same" });
    const again = await start({ name: "same" });
    expect(again.status).toBe(409);
    expect(
      ((await again.json()) as { error: { details: unknown[] } }).error
        .details[0],
    ).toMatchObject({ field: "name", issue: "name_taken" });
    const other = await started({ name: "other" });
    const renamed = await app.request(
      `/v2/agent-sessions/${other.session.id}`,
      {
        method: "PATCH",
        headers: personHeaders(),
        body: JSON.stringify({ name: "same" }),
      },
    );
    expect(renamed.status).toBe(409);
    expect(
      ((await renamed.json()) as { error: { details: unknown[] } }).error
        .details[0],
    ).toMatchObject({ field: "name", issue: "name_taken" });
    await app.request(`/v2/agent-sessions/${first.session.id}`, {
      method: "DELETE",
      headers: personHeaders(),
    });
    expect((await start({ name: "same" })).status).toBe(201);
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

  it("two starts with one name at once: one is started, the other is told the name is taken", async () => {
    // Every start takes the organization's lock first. Both wait on it
    // here, then run one behind the other.
    const answers = await crossUnder(
      (tx) =>
        tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-session-limit:${ORG}`}))`,
      [() => start({ name: "twice" }), () => start({ name: "twice" })],
    );

    expect(answers.map((res) => res.status).sort()).toEqual([201, 409]);
    const refused = answers.find((res) => res.status === 409)!;
    expect(
      ((await refused.json()) as { error: { details: unknown[] } }).error
        .details[0],
    ).toMatchObject({ field: "name", issue: "name_taken" });
    expect(
      await db.agentSession.count({ where: { vaultId: VAULT, name: "twice" } }),
    ).toBe(1);
  });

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
      const { token, session } = await started({ sourceIds: [SOURCE] });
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
        "expiresAt",
        "gateway",
        "id",
        "name",
        "vault",
      ]);

      const list = await app.request("/v2/agent-sessions/me/services", {
        headers: bearer(token),
      });
      expect(list.status).toBe(200);
      const text = await list.text();
      const page = JSON.parse(text) as { data: { id: string }[] };
      // KEY_B is in the vault and was not given. The password manager was
      // given and is not a service.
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
        "GET /v2/agent-sessions/me",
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
