import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  backendPid,
  proofDatabaseUrl,
  waitForBlockedBy,
} from "../testing/pg-proof.js";
import { oldKeyToken, seedOldKey } from "../testing/old-key.js";
import { useOwnPool } from "../testing/pg-own-pool.js";
import { whileRefusingAuditRows } from "../testing/pg-refuse-audit-rows.js";
import type { SessionFreshness } from "../providers/session-freshness.js";

/**
 * The `onecli login` hand-off the install scripts run (`deviceAuthBlock`),
 * on REAL PostgreSQL through the real HTTP stack:
 *
 *   POST /v1/auth/cli/session, then the person confirms in the browser
 *   (POST /v1/auth/cli/confirm), then GET /v1/auth/cli/poll.
 *
 * Proven here: confirm keeps or makes the person's computer, makes its
 * auth key and, for a plain sign-in, a NEW API key, never a copy of an old
 * one, all in one transaction with their audit rows; the id a terminal
 * sends is a hint that only the person's own live computer satisfies; the
 * row holds both keys encrypted, never in plain, until the first poll; the
 * poll hands them out once and clears them; the API key works where the
 * scripts use it (`/v1` with no workspace header, install-complete); a stale
 * session cannot confirm; nothing plain is left in `cli_auth_sessions`.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

let db: Db;
let release: () => Promise<void> = async () => {};
/**
 * Connections held at once, at most, by one case here: 1 (the case's own
 * transaction holding the person's lock) + 2 (the confirms parked on it)
 * + 1 (the query that watches them).
 */
const HELD_AT_ONCE = 1 + 2 + 1;
/** This file's pool: what is held at once, and one for the app's reads. */
const POOL = HELD_AT_ONCE + 1;
let app: Awaited<ReturnType<typeof import("../app.js").createApiApp>>;

const P = "cliloginproof-";
const ORG = `${P}org`;
/** A second organization the same person belongs to. */
const OTHER_ORG = `${P}other-org`;
/** An organization made after a sign-in began, as a sign-up makes one. */
const NEW_ORG = `${P}new-org`;
const WS = `${P}ws`;
/** The first vault a person made in a test's own organization. */
const FIRST_WS = `${P}first-ws`;
const USER = `${P}user`;
/** Another member, with a vault of their own. */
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

const openSession = async (body?: string): Promise<string> => {
  const res = await app.request("/v1/auth/cli/session", {
    method: "POST",
    ...(body ? { body, headers: { "content-type": "application/json" } } : {}),
  });
  expect(res.status).toBe(200);
  const { code } = (await res.json()) as { code: string };
  return code;
};

interface Polled {
  status: string;
  api_key?: string | null;
  api_key_expires_at?: string | null;
  auth_key?: string;
  auth_key_expires_at?: string;
  identity?: { id: string; name: string };
  workspace_id?: string | null;
}

const poll = async (code: string) =>
  (await (
    await app.request(`/v1/auth/cli/poll?code=${code}`)
  ).json()) as Polled;

const confirmStatus = async (code: string) =>
  (
    await app.request("/v1/auth/cli/confirm", {
      method: "POST",
      headers: browser,
      body: JSON.stringify({ code }),
    })
  ).status;

/** A whole sign-in in ORG: what the terminal asked, confirmed, polled. */
const signIn = async (asked?: Record<string, unknown>): Promise<Polled> => {
  const code = await openSession(asked ? JSON.stringify(asked) : undefined);
  expect(await confirmStatus(code)).toBe(200);
  const got = await poll(code);
  expect(got.status).toBe("ok");
  return got;
};

/** What `GET /v2/identity` answers this auth key. */
const identityCall = (authKey: string | undefined) =>
  app.request("/v2/identity", {
    headers: { authorization: `Bearer ${authKey ?? ""}` },
  });

/** The person's live computers in ORG, oldest first, by name. */
const computerNames = async () =>
  (
    await db.identity.findMany({
      where: { organizationId: ORG, userId: USER, deletedAt: null },
      orderBy: { createdAt: "asc" },
      select: { name: true },
    })
  ).map((computer) => computer.name);

const DAY_MS = 24 * 60 * 60 * 1000;
const AUTH_KEY_SHAPE = /^oc_auth_[a-z2-7]{12}_[0-9A-Za-z]{43}$/;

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
 *  first vault. `owner` must already have a user row. */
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
      id: FIRST_WS,
      name: "Dana's vault",
      organizationId: id,
      createdByUserId: owner,
    },
  });
};

describe.skipIf(!PROOF_URL)("onecli login hand-off (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    ({ db, release } = await useOwnPool(PROOF_URL ?? "", POOL));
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
    await db.workspace.deleteMany({ where: { id: { in: [WS, FIRST_WS] } } });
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
    await release();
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
    expect(row.identityAuthKeyId).toBeTruthy();

    const first = await poll(code);
    expect(first.api_key).toMatch(/^oc_key_[a-z2-7]{12}_[0-9A-Za-z]{43}$/);
    expect(first.api_key).not.toBe(OLD_KEY);
    expect(first.auth_key).toMatch(AUTH_KEY_SHAPE);
    expect(row.keyCiphertext).not.toContain(first.api_key ?? "x");
    expect(row.keyCiphertext).not.toContain(first.auth_key ?? "x");

    // The computer: this person's, in this organization, with no vault.
    const computer = await db.identity.findFirstOrThrow({
      where: { organizationId: ORG, userId: USER },
    });
    expect(computer).toMatchObject({
      name: "Computer",
      vaultId: null,
      createdByUserId: USER,
      disabledAt: null,
      deletedAt: null,
    });
    const authKey = await db.identityAuthKey.findUniqueOrThrow({
      where: { id: row.identityAuthKeyId ?? "" },
    });
    expect(authKey).toMatchObject({
      organizationId: ORG,
      identityId: computer.id,
      createdByUserId: USER,
      revokedAt: null,
    });
    expect(
      authKey.expiresAt.getTime() - authKey.createdAt.getTime(),
    ).toBeCloseTo(90 * DAY_MS, -2);

    // The one ok answer: these fields and no other.
    expect(first).toEqual({
      status: "ok",
      api_key: first.api_key,
      api_key_expires_at: expect.any(String),
      auth_key: first.auth_key,
      auth_key_expires_at: authKey.expiresAt.toISOString(),
      identity: { id: computer.id, name: "Computer" },
      workspace_id: WS,
    });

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
      { column_name: "identity_auth_key_id" },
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
    expect(key.expiresAt?.toISOString()).toBe(first.api_key_expires_at);
    expect(
      (key.expiresAt?.getTime() ?? 0) - key.createdAt.getTime(),
    ).toBeCloseTo(90 * DAY_MS, -2);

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

    // The auth key is the computer's: it reads itself, and manages nothing.
    const asComputer = await identityCall(first.auth_key);
    expect(asComputer.status).toBe(200);
    expect(await asComputer.json()).toMatchObject({
      identity: { id: computer.id, kind: "computer", name: "Computer" },
    });
    expect(
      (
        await app.request("/v1/secrets", {
          headers: { authorization: `Bearer ${first.auth_key ?? ""}` },
        })
      ).status,
    ).toBe(403);

    // One row for each thing made, with ids and names only.
    const audits = await db.auditLog.findMany({
      where: { userId: USER },
      select: {
        action: true,
        resource: true,
        organizationId: true,
        workspaceId: true,
        metadata: true,
      },
    });
    const made = { action: "create", organizationId: ORG, workspaceId: null };
    expect(audits.sort((a, b) => a.resource.localeCompare(b.resource))).toEqual(
      [
        {
          ...made,
          resource: "api-key",
          metadata: { keyId: key.id, name: key.name, createdVia: "cli_login" },
        },
        {
          ...made,
          resource: "auth-key",
          metadata: {
            authKeyId: authKey.id,
            name: authKey.name,
            identityId: computer.id,
            createdVia: "cli_login",
          },
        },
        {
          ...made,
          resource: "identity",
          metadata: {
            identityId: computer.id,
            name: "Computer",
            kind: "computer",
            createdVia: "cli_login",
          },
        },
      ],
    );
    const stored = JSON.stringify([audits, row, after]);
    expect(stored).not.toContain(token);
    expect(stored).not.toContain(first.auth_key);
  });

  it("a use-only sign-in makes the computer and its auth key, and no API key", async () => {
    const code = await openSession('{"use_only":true}');
    // The approval page says what it makes before the person confirms.
    const asked = async (query: string) =>
      (
        (await (
          await app.request(`/v1/auth/cli/options${query}`, {
            headers: { authorization: SESSION },
          })
        ).json()) as { useOnly: boolean }
      ).useOnly;
    expect(await asked(`?code=${code}`)).toBe(true);
    expect(await asked(`?code=${await openSession()}`)).toBe(false);
    expect(await asked("?code=not-a-session")).toBe(false);
    expect(await asked("")).toBe(false);

    expect(await confirmStatus(code)).toBe(200);
    const row = await db.cliAuthSession.findUniqueOrThrow({ where: { code } });
    expect(row.managingKeyId).toBeNull();
    const got = await poll(code);
    expect(got).toEqual({
      status: "ok",
      api_key: null,
      api_key_expires_at: null,
      auth_key: expect.stringMatching(AUTH_KEY_SHAPE),
      auth_key_expires_at: expect.any(String),
      identity: { id: expect.any(String), name: "Computer" },
      workspace_id: WS,
    });
    expect(await db.managingKey.count({ where: MADE_KEYS })).toBe(0);
    expect((await identityCall(got.auth_key)).status).toBe(200);
    // A second poll hands none.
    expect(await poll(code)).toEqual({ status: "expired" });

    const audits = await db.auditLog.findMany({
      where: { userId: USER },
      select: { resource: true },
    });
    expect(audits.map((row) => row.resource).sort()).toEqual([
      "auth-key",
      "identity",
    ]);
  });

  it("a second sign-in that names no computer makes its own, and numbers the taken names", async () => {
    const first = await signIn({ computer_name: "Dana's laptop" });
    const second = await signIn({ computer_name: "Dana's laptop" });
    expect(second.identity?.id).not.toBe(first.identity?.id);
    expect(await computerNames()).toEqual([
      "Dana's laptop",
      "Dana's laptop (2)",
    ]);
    expect(second.identity?.name).toBe("Dana's laptop (2)");
    // Each computer keeps its own auth key.
    expect((await identityCall(first.auth_key)).status).toBe(200);
    expect((await identityCall(second.auth_key)).status).toBe(200);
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

  it("a numbered name still fits an identity's 64 characters", async () => {
    const long = "x".repeat(64);
    await signIn({ computer_name: long });
    await signIn({ computer_name: long });
    expect(await computerNames()).toEqual([long, `${"x".repeat(60)} (2)`]);
  });

  it.each([
    ["empty", ""],
    ["only spaces", "   "],
    ["65 characters", "x".repeat(65)],
    ["a control character", "lap\u0007top"],
    ["a line break", "lap\ntop"],
    ["not a string", 7],
  ])(
    "a computer name that is %s is dropped, never refused",
    async (_what, name) => {
      const got = await signIn({ computer_name: name });
      expect(got.identity?.name).toBe("Computer");
      expect(await computerNames()).toEqual(["Computer"]);
    },
  );

  it("signing in again with the computer's own id keeps it and replaces its auth key", async () => {
    const first = await signIn({ computer_name: "Dana's laptop" });
    const computerId = first.identity?.id ?? "";
    const second = await signIn({
      identity_id: computerId,
      // A kept computer keeps its name too.
      computer_name: "Another name",
    });
    expect(second.identity).toEqual({ id: computerId, name: "Dana's laptop" });
    expect(await computerNames()).toEqual(["Dana's laptop"]);

    // The old auth key is off, the new one works.
    expect(second.auth_key).not.toBe(first.auth_key);
    expect((await identityCall(first.auth_key)).status).toBe(401);
    expect((await identityCall(second.auth_key)).status).toBe(200);
    const keys = await db.identityAuthKey.findMany({
      where: { identityId: computerId },
      orderBy: { createdAt: "asc" },
      select: { revokedAt: true },
    });
    expect(keys.map((key) => key.revokedAt !== null)).toEqual([true, false]);

    // The second sign-in made no computer, and its row says what it replaced.
    const audits = await db.auditLog.findMany({
      where: { userId: USER, resource: { in: ["identity", "auth-key"] } },
      orderBy: { createdAt: "asc" },
      select: { resource: true, metadata: true },
    });
    expect(audits.filter((row) => row.resource === "identity")).toHaveLength(1);
    expect(
      audits
        .filter((row) => row.resource === "auth-key")
        .map(
          (row) =>
            (row.metadata as { revokedAuthKeyCount?: number })
              .revokedAuthKeyCount ?? 0,
        ),
    ).toEqual([0, 1]);
  });

  it("a kept computer that is paused stays paused", async () => {
    const first = await signIn();
    const computerId = first.identity?.id ?? "";
    await db.identity.update({
      where: { id: computerId },
      data: { disabledAt: new Date() },
    });
    const second = await signIn({ identity_id: computerId });
    expect(second.identity?.id).toBe(computerId);
    expect((await identityCall(second.auth_key)).status).toBe(403);
  });

  describe("an id that is not the person's own live computer here makes a new one", () => {
    /** A computer with one live auth key, as a sign-in leaves it. */
    const computerOf = async (
      userId: string,
      organizationId: string,
      deletedAt: Date | null = null,
    ) => {
      const { id } = await db.identity.create({
        data: { organizationId, userId, name: "Theirs", deletedAt },
        select: { id: true },
      });
      await db.identityAuthKey.create({
        data: {
          organizationId,
          identityId: id,
          tokenId: `${P}hint-token`,
          secretHash: `${P}hint-hash`,
          name: "onecli login on a terminal",
          expiresAt: new Date(Date.now() + DAY_MS),
        },
      });
      return id;
    };

    const HINTS: [string, () => Promise<string>][] = [
      [
        "another person's computer",
        async () => {
          await db.user.create({
            data: {
              id: OTHER_USER,
              email: `${OTHER_USER}@example.com`,
              externalAuthId: `${OTHER_USER}-auth`,
            },
          });
          await db.organizationMember.create({
            data: {
              organizationId: ORG,
              userId: OTHER_USER,
              userEmail: `${OTHER_USER}@example.com`,
              role: "owner",
            },
          });
          return computerOf(OTHER_USER, ORG);
        },
      ],
      [
        "their own computer in another organization",
        async () => {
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
          return computerOf(USER, OTHER_ORG);
        },
      ],
      [
        "a vault's identity",
        async () => {
          const { id } = await db.identity.create({
            data: { organizationId: ORG, vaultId: WS, name: "CI" },
            select: { id: true },
          });
          return id;
        },
      ],
      [
        "a deleted computer of their own",
        () => computerOf(USER, ORG, new Date()),
      ],
      ["an id that was never made", async () => `${P}made-up`],
    ];

    it.each(HINTS)("%s", async (_what, plant) => {
      const hinted = await plant();
      const before = await db.identityAuthKey.findMany({
        where: { identityId: hinted },
      });
      const code = await openSession(JSON.stringify({ identity_id: hinted }));
      // The same answer as any sign-in: nothing says the id was not kept.
      expect(await confirmIn(code, ORG)).toEqual({ status: "ok" });
      const got = await poll(code);
      expect(got.status).toBe("ok");
      expect(got.identity?.id).not.toBe(hinted);
      expect(got.identity?.name).toBe("Computer");
      const made = await db.identity.findUniqueOrThrow({
        where: { id: got.identity?.id ?? "" },
      });
      expect(made).toMatchObject({
        organizationId: ORG,
        userId: USER,
        vaultId: null,
        deletedAt: null,
      });
      // The named identity got no key and lost none.
      expect(
        await db.identityAuthKey.findMany({ where: { identityId: hinted } }),
      ).toEqual(before);
    });
  });

  it.each(["identity", "auth-key", "api-key"])(
    "a confirm whose %s audit row cannot be written leaves no computer and no key",
    async (resource) => {
      const code = await openSession();
      const status = await whileRefusingAuditRows(
        db,
        "cliloginproof_refuse_audit",
        `NEW.organization_id = '${ORG}' AND NEW.resource = '${resource}'`,
        () => confirmStatus(code),
      );
      expect(status).toBe(500);
      expect(await db.identity.count({ where: { userId: USER } })).toBe(0);
      expect(
        await db.identityAuthKey.count({ where: { organizationId: ORG } }),
      ).toBe(0);
      expect(await db.managingKey.count({ where: MADE_KEYS })).toBe(0);
      expect(await db.auditLog.count({ where: { userId: USER } })).toBe(0);
      // The terminal still waits, and the person can confirm again.
      expect(await poll(code)).toEqual({ status: "pending" });
      expect(await confirmStatus(code)).toBe(200);
    },
  );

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
    expect(await db.identity.count({ where: { userId: USER } })).toBe(0);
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
    expect(await db.identity.count({ where: { userId: USER } })).toBe(0);
  });

  it("a second Confirm by the same person is the same success: one computer, one key of each kind, one set of audit rows", async () => {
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
    expect(await db.identity.count({ where: { userId: USER } })).toBe(1);
    expect(
      await db.identityAuthKey.count({ where: { organizationId: ORG } }),
    ).toBe(1);
    expect(await db.auditLog.count({ where: { userId: USER } })).toBe(3);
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
    expect(await db.identity.count({ where: { userId: USER } })).toBe(1);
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

  it("a poll after the computer was removed hands out neither key", async () => {
    const code = await openSession();
    expect(await confirmStatus(code)).toBe(200);
    const { removeComputersInTx } =
      await import("../services/identity-service.js");
    await db.$transaction((tx) =>
      removeComputersInTx(
        tx,
        { organizationId: ORG, userId: USER },
        new Date(),
      ),
    );
    expect(await poll(code)).toEqual({ status: "expired" });
    const after = await db.cliAuthSession.findUniqueOrThrow({
      where: { code },
    });
    expect(after.keyCiphertext).toBeNull();
  });

  it("a poll after the API key was revoked hands out neither key", async () => {
    const code = await openSession();
    expect(await confirmStatus(code)).toBe(200);
    await db.managingKey.updateMany({
      where: MADE_KEYS,
      data: { revokedAt: new Date() },
    });

    expect(await poll(code)).toEqual({ status: "expired" });
    expect(
      await db.cliAuthSession.findUniqueOrThrow({ where: { code } }),
    ).toMatchObject({ keyCiphertext: null, status: "expired" });
  });

  /** Moves the end of a code's five minutes to `msAgo` before now. */
  const endCode = (code: string, msAgo: number) =>
    db.cliAuthSession.update({
      where: { code },
      data: { expiresAt: new Date(Date.now() - msAgo) },
    });

  it("a Confirm after the code's end leaves a confirmed sign-in whole: its keys are still handed out once", async () => {
    const code = await openSession();
    expect(await confirmStatus(code)).toBe(200);
    await endCode(code, 1_000);

    // A reload of the approval page, or anyone signed in who has the code.
    expect(await confirmStatus(code)).toBe(400);
    expect(
      await db.cliAuthSession.findUniqueOrThrow({ where: { code } }),
    ).toMatchObject({ status: "confirmed", keyCiphertext: expect.any(String) });

    const got = await poll(code);
    expect(got.status).toBe("ok");
    expect((await identityCall(got.auth_key)).status).toBe(200);
    expect(await poll(code)).toEqual({ status: "expired" });
  });

  it("a Confirm after the code's end still expires a sign-in nobody confirmed", async () => {
    const code = await openSession();
    await endCode(code, 1_000);

    expect(await confirmStatus(code)).toBe(400);
    expect(
      await db.cliAuthSession.findUniqueOrThrow({ where: { code } }),
    ).toMatchObject({ status: "expired", keyCiphertext: null });
    expect(await db.identity.count({ where: { userId: USER } })).toBe(0);
  });

  it("a confirmed sign-in nobody polled in time hands out nothing, and its sealed copy is cleared", async () => {
    const MINUTE_MS = 60_000;
    const late = await openSession();
    const inTime = await openSession();
    expect(await confirmStatus(late)).toBe(200);
    expect(await confirmStatus(inTime)).toBe(200);
    // The keys wait five minutes past the code's end, and no longer.
    await endCode(late, 6 * MINUTE_MS);
    await endCode(inTime, 4 * MINUTE_MS);

    expect(await poll(late)).toEqual({ status: "expired" });
    expect(
      await db.cliAuthSession.findUniqueOrThrow({ where: { code: late } }),
    ).toMatchObject({ status: "expired", keyCiphertext: null });
    expect(await poll(late)).toEqual({ status: "expired" });
    // The control: the same sign-in inside the wait is handed out.
    expect((await poll(inTime)).status).toBe("ok");
  });

  it("two sign-ins of one person confirmed at once each make their own computer, numbered", async () => {
    const codes = [await openSession(), await openSession()];
    const statuses: Promise<number>[] = [];
    // Every confirm takes the person's computers lock first. Both wait on
    // it here, then run one behind the other.
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`computers:${ORG}:${USER}`}, 0))`;
      const holder = await backendPid(tx);
      for (const code of codes) statuses.push(confirmStatus(code));
      await waitForBlockedBy(db, holder, { count: 2 });
    });

    expect(await Promise.all(statuses)).toEqual([200, 200]);
    expect(await computerNames()).toEqual(["Computer", "Computer (2)"]);
    expect(
      (
        await db.managingKey.findMany({
          where: MADE_KEYS,
          orderBy: { createdAt: "asc" },
          select: { name: true },
        })
      ).map((key) => key.name),
    ).toEqual(["onecli login on a terminal", "onecli login on a terminal (2)"]);
    for (const code of codes) expect((await poll(code)).status).toBe("ok");
  });

  // While a deploy rolls, a server of the release before may have written
  // the row this server reads.
  describe("a row written by the release before", () => {
    it("a sign-in it began, with no computer named, confirms and polls here", async () => {
      const code = `${P}old-pending`;
      await db.cliAuthSession.create({
        data: { code, expiresAt: new Date(Date.now() + 60_000) },
      });
      expect(await confirmStatus(code)).toBe(200);
      const got = await poll(code);
      expect(got.status).toBe("ok");
      expect(got.identity?.name).toBe("Computer");
    });

    it("a sign-in it confirmed, one key sealed bare, is expired here: no key is handed out half", async () => {
      const { createManagingKey } =
        await import("../services/managing-key-service.js");
      const { getCrypto } = await import("../providers/crypto.js");
      const { ciphertextOwner } = await import("../lib/ciphertext-owners.js");
      const made = await createManagingKey({
        organizationId: ORG,
        userId: USER,
        name: "onecli login on a terminal",
        permissions: ["manage"],
        expiresAt: new Date(Date.now() + DAY_MS),
        createdVia: "cli_login",
      });
      const code = `${P}old-confirmed`;
      const { id } = await db.cliAuthSession.create({
        data: { code, expiresAt: new Date(Date.now() + 60_000) },
        select: { id: true },
      });
      await db.cliAuthSession.update({
        where: { id },
        data: {
          status: "confirmed",
          managingKeyId: made.key.id,
          keyCiphertext: await getCrypto().encrypt(
            made.token,
            ciphertextOwner("cliAuthSession", ORG, id),
          ),
        },
      });

      const res = await app.request(`/v1/auth/cli/poll?code=${code}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "expired" });
      const after = await db.cliAuthSession.findUniqueOrThrow({
        where: { code },
      });
      expect(after).toMatchObject({ keyCiphertext: null, status: "expired" });
      // A reload of its approval page is a refusal, not an error.
      expect(await confirmStatus(code)).toBe(409);
    });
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
      const answer = { status: "ok", firstRunVaultId: FIRST_WS };
      expect(await confirmIn(code, NEW_ORG)).toEqual(answer);
      expect(await confirmIn(code, NEW_ORG)).toEqual(answer);
    });

    it("an organization from before the sign-in stays: an agent signing in for someone who is set up", async () => {
      await db.workspace.create({
        data: {
          id: FIRST_WS,
          name: "Dana's vault",
          organizationId: ORG,
          createdByUserId: USER,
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
