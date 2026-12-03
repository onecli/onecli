import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";
import { oldKeyToken, seedOldKey } from "../testing/old-key.js";
import type { SessionFreshness } from "../providers/session-freshness.js";

/**
 * The `onecli login` hand-off the install scripts run (`deviceAuthBlock`),
 * on REAL PostgreSQL through the real HTTP stack:
 *
 *   POST /v1/auth/cli/session, then the person confirms in the browser
 *   (POST /v1/auth/cli/confirm), then GET /v1/auth/cli/poll.
 *
 * Proven here: confirm makes a NEW managing key and never copies an old
 * one; the row holds the key encrypted, never in plain, until the first
 * poll; the poll hands it out once and clears it; the key works where the
 * scripts use it (`/v1` with no workspace header, install-complete); a stale
 * session cannot confirm; nothing plain is left in `cli_auth_sessions`.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

let db: Db;
let app: Awaited<ReturnType<typeof import("../app.js").createApiApp>>;

const P = "cliloginproof-";
const ORG = `${P}org`;
/** A second organization the same person belongs to. */
const OTHER_ORG = `${P}other-org`;
/** An organization made after a sign-in began, as a sign-up makes one. */
const NEW_ORG = `${P}new-org`;
const WS = `${P}ws`;
/** A personal vault in a test's own organization. */
const PERSONAL_WS = `${P}personal-ws`;
const USER = `${P}user`;
/** Another member, with a personal vault of their own. */
const OTHER_USER = `${P}other-user`;
const OLD_KEY = oldKeyToken("2f");
const SESSION = "Bearer session-of-cli-user";
/** The person's keys made here: every one but the seeded old key. */
const MADE_KEYS = { userId: USER, createdVia: { not: "migrated" } };

let confirmedAt: Date | null = null;

const freshness: SessionFreshness = {
  lastConfirmedAt: async () => confirmedAt,
  confirm: async () => "unsupported",
};

const browser = {
  authorization: SESSION,
  "x-organization-id": ORG,
  "content-type": "application/json",
};

const openSession = async (): Promise<string> => {
  const res = await app.request("/v1/auth/cli/session", { method: "POST" });
  expect(res.status).toBe(200);
  const { code } = (await res.json()) as { code: string };
  return code;
};

const poll = async (code: string) =>
  (await (await app.request(`/v1/auth/cli/poll?code=${code}`)).json()) as {
    status: string;
    api_key?: string;
    workspace_id?: string | null;
    expires_at?: string | null;
  };

const confirmIn = async (code: string, organizationId: string) => {
  const res = await app.request("/v1/auth/cli/confirm", {
    method: "POST",
    headers: { ...browser, "x-organization-id": organizationId },
    body: JSON.stringify({ code }),
  });
  expect(res.status).toBe(200);
  return res.json();
};

/** An organization made now, with the person in it and `owner`'s
 *  personal vault. `owner` must already have a user row. */
const organizationWithVault = async (id: string, owner: string) => {
  await db.organization.create({ data: { id, name: id, slug: `${id}-slug` } });
  for (const userId of new Set([USER, owner])) {
    await db.organizationMember.create({
      data: {
        organizationId: id,
        userId,
        userEmail: `${userId}@example.com`,
        role: "owner",
      },
    });
  }
  await db.workspace.create({
    data: {
      id: PERSONAL_WS,
      name: "Personal",
      organizationId: id,
      createdByUserId: owner,
      personalUserId: owner,
    },
  });
};

describe.skipIf(!PROOF_URL)("onecli login hand-off (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    ({ db } = await import("@onecli/db"));
    const { createApiApp } = await import("../app.js");
    const { initSessionEnforcer } =
      await import("../providers/session-enforcer.js");
    initSessionEnforcer(async () => null);
    const memberOf = async (userId: string, organizationId: string) =>
      (await db.organizationMember.count({
        where: { userId, organizationId, status: { not: "suspended" } },
      })) > 0;
    app = createApiApp(
      {
        getSession: async (request) =>
          request.headers.get("authorization") === SESSION
            ? { id: `${USER}-auth`, email: `${USER}@example.com` }
            : null,
      },
      {
        sessionFreshness: freshness,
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

  beforeEach(async () => {
    confirmedAt = new Date();
    await db.cliAuthSession.deleteMany({});
    await db.auditLog.deleteMany({ where: { userId: USER } });
    await db.onboardingSurvey.deleteMany({ where: { workspaceId: WS } });
    await db.managingKey.deleteMany({ where: { userId: USER } });
    await db.workspace.deleteMany({ where: { id: { in: [WS, PERSONAL_WS] } } });
    await db.organizationMember.deleteMany({
      where: { organizationId: { in: [ORG, OTHER_ORG, NEW_ORG] } },
    });
    await db.user.deleteMany({ where: { id: { in: [USER, OTHER_USER] } } });
    await db.organization.deleteMany({
      where: { id: { in: [ORG, OTHER_ORG, NEW_ORG] } },
    });

    await db.organization.create({
      data: { id: ORG, name: ORG, slug: `${ORG}-slug` },
    });
    await db.user.create({
      data: {
        id: USER,
        email: `${USER}@example.com`,
        externalAuthId: `${USER}-auth`,
      },
    });
    await db.organizationMember.create({
      data: {
        organizationId: ORG,
        userId: USER,
        userEmail: `${USER}@example.com`,
        role: "owner",
      },
    });
    await db.workspace.create({
      data: { id: WS, name: WS, organizationId: ORG, createdByUserId: USER },
    });
    // The person's old key, stored as its hash: confirm must never hand
    // this out.
    await seedOldKey({
      key: OLD_KEY,
      userId: USER,
      organizationId: ORG,
      workspaceId: WS,
    });
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("hands a new key to the terminal once, never in plain at rest", async () => {
    const code = await openSession();
    expect(await poll(code)).toEqual({ status: "pending" });

    const confirm = await app.request("/v1/auth/cli/confirm", {
      method: "POST",
      headers: browser,
      body: JSON.stringify({ code }),
    });
    expect(confirm.status).toBe(200);

    const row = await db.cliAuthSession.findUniqueOrThrow({ where: { code } });
    expect(row.keyCiphertext).toBeTruthy();
    expect(row.managingKeyId).toBeTruthy();

    const first = await poll(code);
    expect(first.status).toBe("ok");
    expect(first.api_key).toMatch(/^oc_key_[a-z2-7]{12}_[0-9A-Za-z]{43}$/);
    expect(first.api_key).not.toBe(OLD_KEY);
    expect(first.workspace_id).toBe(WS);
    expect(typeof first.expires_at).toBe("string");
    expect(row.keyCiphertext).not.toContain(first.api_key ?? "x");

    // Once: the second poll gets nothing, and nothing is left on the row.
    expect(await poll(code)).toEqual({ status: "expired" });
    const after = await db.cliAuthSession.findUniqueOrThrow({
      where: { code },
    });
    expect(after.keyCiphertext).toBeNull();
    // And the table has no column a plain key could be kept in.
    expect(
      await db.$queryRaw<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'cli_auth_sessions'
           AND column_name LIKE '%key%'
         ORDER BY column_name`,
    ).toEqual([
      { column_name: "key_ciphertext" },
      { column_name: "managing_key_id" },
    ]);

    const key = await db.managingKey.findUniqueOrThrow({
      where: { id: row.managingKeyId ?? "" },
    });
    expect(key).toMatchObject({
      organizationId: ORG,
      userId: USER,
      permissions: ["manage"],
      createdVia: "cli_login",
      revokedAt: null,
    });
    expect(key.expiresAt?.toISOString()).toBe(first.expires_at);
    expect(
      (key.expiresAt?.getTime() ?? 0) - key.createdAt.getTime(),
    ).toBeCloseTo(90 * 24 * 60 * 60 * 1000, -2);

    // Where the scripts and today's CLI use it.
    const token = first.api_key ?? "";
    const bearer = { authorization: `Bearer ${token}` };
    expect((await app.request("/v1/user", { headers: bearer })).status).toBe(
      200,
    );
    expect((await app.request("/v1/secrets", { headers: bearer })).status).toBe(
      200,
    );
    const done = await app.request("/v1/onboarding/install-complete", {
      method: "POST",
      headers: { "X-API-Key": token, "content-type": "application/json" },
      body: JSON.stringify({ type: "install" }),
    });
    expect(done.status).toBe(200);
    expect(
      await db.onboardingSurvey.count({ where: { workspaceId: WS } }),
    ).toBe(1);

    // Audited with ids only.
    const audits = await db.auditLog.findMany({ where: { userId: USER } });
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(token);
  });

  it("a second login gets its own key with its own name", async () => {
    for (let i = 0; i < 2; i += 1) {
      const code = await openSession();
      await app.request("/v1/auth/cli/confirm", {
        method: "POST",
        headers: browser,
        body: JSON.stringify({ code }),
      });
      expect((await poll(code)).status).toBe("ok");
    }
    const names = (
      await db.managingKey.findMany({
        where: MADE_KEYS,
        orderBy: { createdAt: "asc" },
      })
    ).map((k) => k.name);
    expect(names).toEqual([
      "onecli login on a terminal",
      "onecli login on a terminal (2)",
    ]);
  });

  it("a stale session cannot confirm, and no key is made", async () => {
    confirmedAt = new Date(Date.now() - 11 * 60 * 1000);
    const code = await openSession();
    const res = await app.request("/v1/auth/cli/confirm", {
      method: "POST",
      headers: browser,
      body: JSON.stringify({ code }),
    });
    expect(res.status).toBe(403);
    expect(await db.managingKey.count({ where: MADE_KEYS })).toBe(0);
    expect(await poll(code)).toEqual({ status: "pending" });
  });

  it("a key cannot confirm", async () => {
    const code = await openSession();
    const res = await app.request("/v1/auth/cli/confirm", {
      method: "POST",
      headers: { authorization: `Bearer ${OLD_KEY}` },
      body: JSON.stringify({ code }),
    });
    expect(res.status).toBe(403);
    expect(await db.managingKey.count({ where: MADE_KEYS })).toBe(0);
  });

  it("a second Confirm by the same person is the same success: one key, one audit row", async () => {
    const code = await openSession();
    const confirmAgain = () =>
      app.request("/v1/auth/cli/confirm", {
        method: "POST",
        headers: browser,
        body: JSON.stringify({ code }),
      });
    expect((await confirmAgain()).status).toBe(200);
    expect((await confirmAgain()).status).toBe(200);
    // And once the terminal has taken the key.
    expect((await poll(code)).status).toBe("ok");
    expect((await confirmAgain()).status).toBe(200);
    expect(await db.managingKey.count({ where: MADE_KEYS })).toBe(1);
    expect(await db.auditLog.count({ where: { userId: USER } })).toBe(1);
  });

  it("a confirmed code cannot be confirmed again for another organization", async () => {
    await db.organization.create({
      data: { id: OTHER_ORG, name: OTHER_ORG, slug: `${OTHER_ORG}-slug` },
    });
    await db.organizationMember.create({
      data: {
        organizationId: OTHER_ORG,
        userId: USER,
        userEmail: `${USER}@example.com`,
        role: "owner",
      },
    });
    const code = await openSession();
    const once = await app.request("/v1/auth/cli/confirm", {
      method: "POST",
      headers: browser,
      body: JSON.stringify({ code }),
    });
    expect(once.status).toBe(200);
    const elsewhere = await app.request("/v1/auth/cli/confirm", {
      method: "POST",
      headers: { ...browser, "x-organization-id": OTHER_ORG },
      body: JSON.stringify({ code }),
    });
    expect(elsewhere.status).toBe(409);
    expect(await db.managingKey.count({ where: MADE_KEYS })).toBe(1);
  });

  it("a poll after the key was deleted clears the sealed copy", async () => {
    const code = await openSession();
    const confirm = await app.request("/v1/auth/cli/confirm", {
      method: "POST",
      headers: browser,
      body: JSON.stringify({ code }),
    });
    expect(confirm.status).toBe(200);
    const row = await db.cliAuthSession.findUniqueOrThrow({ where: { code } });
    expect(row.keyCiphertext).toBeTruthy();
    await db.managingKey.delete({ where: { id: row.managingKeyId ?? "" } });

    expect(await poll(code)).toEqual({ status: "expired" });
    const after = await db.cliAuthSession.findUniqueOrThrow({
      where: { code },
    });
    expect(after.keyCiphertext).toBeNull();
    expect(after.status).toBe("expired");
    // And it stays that way.
    expect(await poll(code)).toEqual({ status: "expired" });
  });

  it("install-complete refuses a login key once its person left", async () => {
    const code = await openSession();
    await app.request("/v1/auth/cli/confirm", {
      method: "POST",
      headers: browser,
      body: JSON.stringify({ code }),
    });
    const token = (await poll(code)).api_key ?? "";
    await db.organizationMember.updateMany({
      where: { organizationId: ORG, userId: USER },
      data: { status: "suspended" },
    });
    const done = await app.request("/v1/onboarding/install-complete", {
      method: "POST",
      headers: { "X-API-Key": token, "content-type": "application/json" },
      body: JSON.stringify({ type: "install" }),
    });
    expect(done.status).toBe(401);
    expect(
      await db.onboardingSurvey.count({ where: { workspaceId: WS } }),
    ).toBe(0);
  });

  describe("where the browser goes after Confirm", () => {
    beforeEach(async () => {
      await db.user.create({
        data: {
          id: OTHER_USER,
          email: `${OTHER_USER}@example.com`,
          externalAuthId: `${OTHER_USER}-auth`,
        },
      });
    });

    it("a sign-up made during this sign-in goes on to its own vault, after a reload too", async () => {
      const code = await openSession();
      // The sign-up through the approval link makes the organization.
      await organizationWithVault(NEW_ORG, USER);
      const answer = { status: "ok", firstRunVaultId: PERSONAL_WS };
      expect(await confirmIn(code, NEW_ORG)).toEqual(answer);
      expect(await confirmIn(code, NEW_ORG)).toEqual(answer);
    });

    it("an organization from before the sign-in stays: an agent signing in for someone who is set up", async () => {
      await db.workspace.create({
        data: {
          id: PERSONAL_WS,
          name: "Personal",
          organizationId: ORG,
          createdByUserId: USER,
          personalUserId: USER,
        },
      });
      const code = await openSession();
      expect(await confirmIn(code, ORG)).toEqual({ status: "ok" });
    });

    it("never names another person's vault", async () => {
      const code = await openSession();
      await organizationWithVault(NEW_ORG, OTHER_USER);
      expect(await confirmIn(code, NEW_ORG)).toEqual({ status: "ok" });
    });

    it("never names a vault in an organization other than the one approved", async () => {
      const code = await openSession();
      await organizationWithVault(NEW_ORG, USER);
      expect(await confirmIn(code, ORG)).toEqual({ status: "ok" });
    });
  });
});
