import { beforeEach, describe, expect, it, vi } from "vitest";

// The managing-key branches of `/v2/keys` and `auth()`, with the database
// and the key check stubbed: the permission check, the session-only rule,
// the recent sign-in rule, the refused Idempotency-Key, and which token
// families reach a person's routes at all. The real lookups are proven on
// PostgreSQL in keys.pg.test.ts.

vi.hoisted(() => {
  process.env.CREDENTIAL_PEPPER_SECRET =
    "keys-unit-pepper-0123456789abcdefghijkl";
  process.env.OAUTH_STATE_SECRET = "keys-unit-secret";
});

const ORG = "org-1";
const SESSION = "Bearer a-session";
const SECRET = "A".repeat(43);
const MANAGE_KEY = `oc_key_aaaaaaaaaaaa_${SECRET}`;
const APPROVE_KEY = `oc_key_bbbbbbbbbbbb_${SECRET}`;
const AGENT = `oc_agent_cccccccccccc_${SECRET}`;
const CONNECT = `oc_connect_dddddddddddd_${SECRET}`;

const created = vi.hoisted(() => ({ calls: 0 }));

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

vi.mock("@onecli/db", async () => {
  const { auditRawAsCreate, mockTransaction } =
    await import("../../testing/audit-raw-mock");
  const mock = {
    Prisma: { PrismaClientKnownRequestError: class extends Error {} },
    db: {
      // No agent session is stored: a made-up token checks out as nothing.
      agentSession: {
        findUnique: async () => null,
        findFirst: async () => null,
      },
      user: {
        findUnique: async () => ({ id: "user-1", email: "a@example.test" }),
      },
      organizationMember: {
        findFirst: async () => ({ organizationId: "org-1", userId: "user-1" }),
      },
      workspace: { findFirst: async () => null, findUnique: async () => null },
      auditLog: { create: async () => ({}) },
      managingKey: {
        create: async () => {
          created.calls += 1;
          return {
            id: "key-new",
            name: "ci",
            permissions: ["manage"],
            createdVia: "dashboard",
            createdAt: new Date("2026-11-24T00:00:00Z"),
            expiresAt: null,
            lastUsedAt: null,
          };
        },
        findMany: async () => [],
      },
    },
  };
  const db = (mock as { db: Record<string, unknown> }).db;
  db.$executeRaw ??= auditRawAsCreate(async () => ({}));
  db.$transaction ??= mockTransaction(() => db);
  return mock;
});

vi.mock("../gateway-invalidate", () => ({
  flushGatewayCache: async () => {},
}));

vi.mock("../../services/managing-key-service", async (importOriginal) => {
  const real =
    await importOriginal<
      typeof import("../../services/managing-key-service")
    >();
  return {
    ...real,
    authenticateManagingKey: async (token: string) => {
      if (token === MANAGE_KEY || token === APPROVE_KEY) {
        return {
          id: token === MANAGE_KEY ? "key-m" : "key-a",
          organizationId: "org-1",
          userId: "user-1",
          permissions: token === MANAGE_KEY ? ["manage"] : ["approve"],
          legacyWorkspaceId: null,
          legacyScope: null,
        };
      }
      return null;
    },
  };
});

const { createApiApp } = await import("../../app");
const { initSessionFreshness } =
  await import("../../providers/session-freshness");
const { requireRecentSignIn, RECENT_SIGN_IN_SECONDS } =
  await import("../recent-sign-in");
const { initSessionEnforcer } =
  await import("../../providers/session-enforcer");

// Every session passes, in both lanes.
initSessionEnforcer(async () => null);
// The app is built with no build hooks, so the test brings its own access
// check: the hosted edition has no default and refuses to answer without one.
const { initAccessCheck } = await import("../../providers/access-check");
const { fixedAccessCheck } = await import("../../testing/fixed-access-check");
initAccessCheck(fixedAccessCheck("owner"));

let confirmedAt: Date | null = null;

const app = createApiApp(
  {
    getSession: async (request) =>
      request.headers.get("authorization") === SESSION
        ? { id: "ext-1", email: "a@example.test" }
        : null,
  },
  {
    sessionFreshness: {
      lastConfirmedAt: async () => confirmedAt,
      confirm: async () => "unsupported",
    },
  },
);

const headers = (auth: string, extra: Record<string, string> = {}) => ({
  authorization: auth,
  "x-organization-id": ORG,
  "content-type": "application/json",
  ...extra,
});

const post = (auth: string, extra: Record<string, string> = {}) =>
  app.request("/v2/keys", {
    method: "POST",
    headers: headers(auth, extra),
    body: JSON.stringify({ name: "ci" }),
  });

const issueOf = async (res: Response) =>
  ((await res.json()) as { error: { details: { issue: string }[] } }).error
    .details[0]?.issue;

describe("/v2/keys auth", () => {
  beforeEach(() => {
    confirmedAt = new Date();
    created.calls = 0;
    pepper.on = true;
  });

  it("answers 503 unavailable, naming the setting, when the server cannot hash keys", async () => {
    pepper.on = false;
    const res = await post(SESSION);
    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      error: { code: string; message: string; details: unknown[] };
    };
    expect(body.error.code).toBe("unavailable");
    expect(body.error.message).toContain("CREDENTIAL_PEPPER_SECRET");
    expect(body.error.message).not.toContain(
      process.env.CREDENTIAL_PEPPER_SECRET ?? "never",
    );
    expect(created.calls).toBe(0);
  });

  it("a confirmed session makes a key (positive control)", async () => {
    const res = await post(SESSION);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { key: string };
    expect(body.key).toMatch(/^oc_key_/);
    expect(created.calls).toBe(1);
  });

  it("a key never makes a key", async () => {
    const res = await post(`Bearer ${MANAGE_KEY}`);
    expect(res.status).toBe(403);
    expect(await issueOf(res)).toBe("session_required");
    expect(created.calls).toBe(0);
  });

  it("a session that has not confirmed is refused with reauthentication_required", async () => {
    confirmedAt = null;
    const res = await post(SESSION);
    expect(res.status).toBe(403);
    expect(await issueOf(res)).toBe("reauthentication_required");
    confirmedAt = new Date(Date.now() - (RECENT_SIGN_IN_SECONDS + 1) * 1000);
    expect((await post(SESSION)).status).toBe(403);
    expect(created.calls).toBe(0);
  });

  it("refuses Idempotency-Key, so the shown-once key is never stored", async () => {
    const res = await post(SESSION, { "idempotency-key": "k1" });
    expect(res.status).toBe(400);
    expect(created.calls).toBe(0);
  });

  it("a manage key reads the list, an approve-only key does not", async () => {
    const ok = await app.request("/v2/keys", {
      headers: headers(`Bearer ${MANAGE_KEY}`),
    });
    expect(ok.status).toBe(200);
    const refused = await app.request("/v2/keys", {
      headers: headers(`Bearer ${APPROVE_KEY}`),
    });
    expect(refused.status).toBe(403);
    expect(await issueOf(refused)).toBe("key_permission");
  });

  it.each([
    ["an agent session token", AGENT],
    ["a connect token", CONNECT],
    ["a made-up key", `oc_key_zzzzzzzzzzzz_${SECRET}`],
  ])("refuses %s with one 401", async (_name, token) => {
    const res = await app.request("/v2/keys", {
      headers: headers(`Bearer ${token}`),
    });
    expect(res.status).toBe(401);
    const v1 = await app.request("/v1/user", {
      headers: headers(`Bearer ${token}`),
    });
    expect(v1.status).toBe(401);
    expect(await v1.json()).toEqual({
      error: {
        message: "Invalid API key or token.",
        type: "authentication_error",
      },
    });
  });

  it("no token in the error answers", async () => {
    for (const token of [AGENT, CONNECT, MANAGE_KEY, APPROVE_KEY]) {
      const res = await app.request("/v2/keys", {
        method: "POST",
        headers: headers(`Bearer ${token}`),
        body: JSON.stringify({ name: "x" }),
      });
      expect(await res.text()).not.toContain(token);
    }
  });
});

describe("requireRecentSignIn", () => {
  const req = new Request("http://x");

  it("passes inside the window and fails at its edge", async () => {
    const now = new Date("2026-11-24T12:00:00Z");
    initSessionFreshness({
      lastConfirmedAt: async () => new Date(now.getTime() - 599_000),
      confirm: async () => "unsupported",
    });
    expect(
      await requireRecentSignIn({ scope: "session" }, req, 600, now),
    ).toEqual({ ok: true });
    initSessionFreshness({
      lastConfirmedAt: async () => new Date(now.getTime() - 601_000),
      confirm: async () => "unsupported",
    });
    expect(
      await requireRecentSignIn({ scope: "session" }, req, 600, now),
    ).toEqual({
      ok: false,
      reason: "reauthentication_required",
    });
  });

  it("refuses a time in the future and any key", async () => {
    const now = new Date("2026-11-24T12:00:00Z");
    initSessionFreshness({
      lastConfirmedAt: async () => new Date(now.getTime() + 60_000),
      confirm: async () => "unsupported",
    });
    expect(
      (await requireRecentSignIn({ scope: "session" }, req, 600, now)).ok,
    ).toBe(false);
    initSessionFreshness({
      lastConfirmedAt: async () => now,
      confirm: async () => "unsupported",
    });
    expect(
      await requireRecentSignIn({ scope: "organization" }, req, 600, now),
    ).toEqual({
      ok: false,
      reason: "key",
    });
  });

  it("with no host value, nothing is recent (fails closed)", async () => {
    initSessionFreshness(null);
    expect((await requireRecentSignIn({ scope: "session" }, req)).ok).toBe(
      false,
    );
  });
});
