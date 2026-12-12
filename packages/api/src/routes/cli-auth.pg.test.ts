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
 * The `onecli login` hand-off, on REAL PostgreSQL through the real HTTP
 * stack:
 *
 *   POST /v1/auth/cli/session, then the person confirms in the browser
 *   (POST /v1/auth/cli/confirm), then GET /v1/auth/cli/poll.
 *
 * Proven here: confirm keeps or makes the person's device and makes its one
 * device key (`oc_device_`, 90 days, `manage` unless `use_only`), never an
 * API key, all in one transaction with its audit rows; the id a terminal
 * sends is a hint that only the person's own live, unpaused device
 * satisfies; signing in again on a device replaces its key; the row holds
 * the key sealed, never in plain, until the first poll; the poll hands it
 * out once and clears it; a stale session cannot confirm; nothing plain is
 * left in `cli_auth_sessions`.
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
/** The person's managing keys made here: every one but the seeded old key. */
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
  device_key?: string;
  device_key_expires_at?: string;
  device?: { id: string; name: string };
  manages?: boolean;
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

/** What `GET /v2/identity` answers this key. */
const identityCall = (key: string | undefined) =>
  app.request("/v2/identity", {
    headers: { authorization: `Bearer ${key ?? ""}` },
  });

/** The person's live devices in ORG, oldest first, by name. */
const deviceNames = async () =>
  (
    await db.identity.findMany({
      where: { organizationId: ORG, userId: USER, deletedAt: null },
      orderBy: { createdAt: "asc" },
      select: { name: true },
    })
  ).map((device) => device.name);

const DAY_MS = 24 * 60 * 60 * 1000;
const DEVICE_KEY_SHAPE = /^oc_device_[a-z2-7]{12}_[0-9A-Za-z]{43}$/;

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
    await db.auditLog.deleteMany({
      where: { systemActor: "cli-login-cleanup", organizationId: ORG },
    });
    await db.onboardingSurvey.deleteMany({ where: { workspaceId: WS } });
    await db.managingKey.deleteMany({ where: { userId: USER } });
    await db.identity.deleteMany({
      where: { organizationId: { in: [ORG, OTHER_ORG, NEW_ORG] } },
    });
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

  it("hands one new device key to the terminal once, never in plain at rest, and makes no API key", async () => {
    const code = await openSession();
    expect(await poll(code)).toEqual({ status: "pending" });
    expect(await confirmStatus(code)).toBe(200);

    const row = await db.cliAuthSession.findUniqueOrThrow({ where: { code } });
    expect(row.keyCiphertext).toBeTruthy();
    expect(row.deviceKeyId).toBeTruthy();
    expect(row.managingKeyId).toBeNull();

    const first = await poll(code);
    expect(first.device_key).toMatch(DEVICE_KEY_SHAPE);
    expect(first.device_key).not.toBe(OLD_KEY);
    expect(row.keyCiphertext).not.toContain(first.device_key ?? "x");

    // The device: this person's, in this organization, with no vault.
    const device = await db.identity.findFirstOrThrow({
      where: { organizationId: ORG, userId: USER },
    });
    expect(device).toMatchObject({
      name: "Device",
      vaultId: null,
      createdByUserId: USER,
      disabledAt: null,
      deletedAt: null,
    });
    const key = await db.identityAuthKey.findUniqueOrThrow({
      where: { id: row.deviceKeyId ?? "" },
    });
    expect(key).toMatchObject({
      organizationId: ORG,
      identityId: device.id,
      name: "onecli login",
      permissions: ["manage"],
      createdByUserId: USER,
      revokedAt: null,
    });
    expect(key.expiresAt.getTime() - key.createdAt.getTime()).toBeCloseTo(
      90 * DAY_MS,
      -2,
    );

    // The one ok answer: these fields and no other.
    expect(first).toEqual({
      status: "ok",
      device_key: first.device_key,
      device_key_expires_at: key.expiresAt.toISOString(),
      device: { id: device.id, name: "Device" },
      manages: true,
      workspace_id: WS,
    });
    // No API key was made.
    expect(await db.managingKey.count({ where: MADE_KEYS })).toBe(0);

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

    // The device key acts as its person, and reads itself as the device.
    const token = first.device_key ?? "";
    const bearer = { authorization: `Bearer ${token}` };
    expect((await app.request("/v1/user", { headers: bearer })).status).toBe(
      200,
    );
    const asDevice = await identityCall(token);
    expect(asDevice.status).toBe(200);
    expect(await asDevice.json()).toMatchObject({
      identity: { id: device.id, kind: "device", name: "Device" },
      key: { id: key.id, name: "onecli login" },
    });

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
          resource: "device",
          metadata: { deviceId: device.id, name: "Device" },
        },
        {
          ...made,
          resource: "device-key",
          metadata: {
            deviceKeyId: key.id,
            deviceId: device.id,
            deviceName: "Device",
            manages: true,
            expiresAt: key.expiresAt.toISOString(),
          },
        },
      ],
    );
    const stored = JSON.stringify([audits, row, after]);
    expect(stored).not.toContain(token);
    expect(stored).not.toContain(token.split("_").at(-1));
  });

  it("a use-only sign-in makes a device key that only starts agent sessions", async () => {
    const code = await openSession('{"use_only":true}');
    expect(await confirmStatus(code)).toBe(200);
    const got = await poll(code);
    expect(got).toEqual({
      status: "ok",
      device_key: expect.stringMatching(DEVICE_KEY_SHAPE),
      device_key_expires_at: expect.any(String),
      device: { id: expect.any(String), name: "Device" },
      manages: false,
      workspace_id: WS,
    });
    expect(
      await db.identityAuthKey.findFirstOrThrow({
        where: { identityId: got.device?.id ?? "" },
        select: { permissions: true },
      }),
    ).toEqual({ permissions: [] });
    expect(await db.managingKey.count({ where: MADE_KEYS })).toBe(0);
    expect((await identityCall(got.device_key)).status).toBe(200);
    const audits = await db.auditLog.findMany({
      where: { userId: USER },
      select: { resource: true, metadata: true },
    });
    expect(audits.map((row) => row.resource).sort()).toEqual([
      "device",
      "device-key",
    ]);
    expect(
      audits.find((row) => row.resource === "device-key")?.metadata,
    ).toMatchObject({ manages: false });
  });

  describe("what the approval page is told before Confirm", () => {
    const options = async (query: string) =>
      (await (
        await app.request(`/v1/auth/cli/options${query}`, {
          headers: { authorization: SESSION },
        })
      ).json()) as { useOnly: boolean; deviceName: string | null };

    it("says whether the key only starts sessions, and the name the terminal gave", async () => {
      const named = await openSession(
        JSON.stringify({ use_only: true, device_name: "Dana's laptop" }),
      );
      expect(await options(`?code=${named}`)).toMatchObject({
        useOnly: true,
        deviceName: "Dana's laptop",
      });
      expect(await options(`?code=${await openSession()}`)).toMatchObject({
        useOnly: false,
        deviceName: null,
      });
      for (const query of ["?code=not-a-session", ""]) {
        expect(await options(query)).toMatchObject({
          useOnly: false,
          deviceName: null,
        });
      }
    });
  });

  it("a second sign-in that names no device makes its own, and numbers the taken names", async () => {
    const first = await signIn({ device_name: "Dana's laptop" });
    const second = await signIn({ device_name: "Dana's laptop" });
    expect(second.device?.id).not.toBe(first.device?.id);
    expect(await deviceNames()).toEqual(["Dana's laptop", "Dana's laptop (2)"]);
    expect(second.device?.name).toBe("Dana's laptop (2)");
    // Each device keeps its own key.
    expect((await identityCall(first.device_key)).status).toBe(200);
    expect((await identityCall(second.device_key)).status).toBe(200);
  });

  it("a numbered name still fits a device's 64 characters", async () => {
    const long = "x".repeat(64);
    await signIn({ device_name: long });
    await signIn({ device_name: long });
    expect(await deviceNames()).toEqual([long, `${"x".repeat(60)} (2)`]);
  });

  it.each([
    ["empty", ""],
    ["only spaces", "   "],
    ["65 characters", "x".repeat(65)],
    ["a control character", "lap\u0007top"],
    ["a line break", "lap\ntop"],
    ["not a string", 7],
  ])(
    "a device name that is %s is dropped, never refused",
    async (_what, name) => {
      const got = await signIn({ device_name: name });
      expect(got.device?.name).toBe("Device");
      expect(await deviceNames()).toEqual(["Device"]);
    },
  );

  it("signing in again with the device's own id keeps it and replaces its key", async () => {
    const first = await signIn({ device_name: "Dana's laptop" });
    const deviceId = first.device?.id ?? "";
    const second = await signIn({
      device_id: deviceId,
      // A kept device keeps its name too.
      device_name: "Another name",
      use_only: true,
    });
    expect(second.device).toEqual({ id: deviceId, name: "Dana's laptop" });
    expect(second.manages).toBe(false);
    expect(await deviceNames()).toEqual(["Dana's laptop"]);

    // The old key is off, the new one works.
    expect(second.device_key).not.toBe(first.device_key);
    expect((await identityCall(first.device_key)).status).toBe(401);
    expect((await identityCall(second.device_key)).status).toBe(200);
    const keys = await db.identityAuthKey.findMany({
      where: { identityId: deviceId },
      orderBy: { createdAt: "asc" },
      select: { revokedAt: true },
    });
    expect(keys.map((key) => key.revokedAt !== null)).toEqual([true, false]);

    // The second sign-in made no device, and its row says what it replaced.
    const audits = await db.auditLog.findMany({
      where: { userId: USER },
      orderBy: { createdAt: "asc" },
      select: { resource: true, metadata: true },
    });
    expect(audits.filter((row) => row.resource === "device")).toHaveLength(1);
    expect(
      audits
        .filter((row) => row.resource === "device-key")
        .map(
          (row) =>
            (row.metadata as { replacedKeyCount?: number }).replacedKeyCount ??
            0,
        ),
    ).toEqual([0, 1]);
  });

  it("a paused device is never signed in again: a new device takes its place", async () => {
    const first = await signIn({ device_name: "laptop" });
    const pausedId = first.device?.id ?? "";
    await db.identity.update({
      where: { id: pausedId },
      data: { disabledAt: new Date() },
    });
    const second = await signIn({ device_id: pausedId });
    expect(second.device?.id).not.toBe(pausedId);
    expect((await identityCall(second.device_key)).status).toBe(200);
    // The paused one is as it was: paused, with its key, and no new one.
    expect(
      await db.identity.findUniqueOrThrow({ where: { id: pausedId } }),
    ).toMatchObject({ disabledAt: expect.any(Date), deletedAt: null });
    expect(
      await db.identityAuthKey.count({ where: { identityId: pausedId } }),
    ).toBe(1);
  });

  describe("an id that is not the person's own live device here makes a new one", () => {
    /** A device with one live key, as a sign-in leaves it. */
    const deviceOf = async (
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
          name: "onecli login",
          permissions: ["manage"],
          expiresAt: new Date(Date.now() + DAY_MS),
        },
      });
      return id;
    };

    const HINTS: [string, () => Promise<string>][] = [
      [
        "another person's device",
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
          return deviceOf(OTHER_USER, ORG);
        },
      ],
      [
        "their own device in another organization",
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
          return deviceOf(USER, OTHER_ORG);
        },
      ],
      [
        "a machine of a vault",
        async () => {
          const { id } = await db.identity.create({
            data: { organizationId: ORG, vaultId: WS, name: "CI" },
            select: { id: true },
          });
          return id;
        },
      ],
      [
        "a signed-out device of their own",
        () => deviceOf(USER, ORG, new Date()),
      ],
      ["an id that was never made", async () => `${P}made-up`],
    ];

    it.each(HINTS)("%s", async (_what, plant) => {
      const hinted = await plant();
      const before = await db.identityAuthKey.findMany({
        where: { identityId: hinted },
      });
      const code = await openSession(JSON.stringify({ device_id: hinted }));
      // The same answer as any sign-in: nothing says the id was not kept.
      expect(await confirmIn(code, ORG)).toEqual({ status: "ok" });
      const got = await poll(code);
      expect(got.status).toBe("ok");
      expect(got.device?.id).not.toBe(hinted);
      expect(got.device?.name).toBe("Device");
      const made = await db.identity.findUniqueOrThrow({
        where: { id: got.device?.id ?? "" },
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

  it.each(["device", "device-key"])(
    "a confirm whose %s audit row cannot be written leaves no device and no key",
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
      expect(await db.auditLog.count({ where: { userId: USER } })).toBe(0);
      // The terminal still waits, and the person can confirm again.
      expect(await poll(code)).toEqual({ status: "pending" });
      expect(await confirmStatus(code)).toBe(200);
    },
  );

  it("a stale session cannot confirm, and no key is made", async () => {
    confirmedAt = new Date(Date.now() - 11 * 60 * 1000);
    const code = await openSession();
    expect(await confirmStatus(code)).toBe(403);
    expect(await db.identity.count({ where: { userId: USER } })).toBe(0);
    expect(await poll(code)).toEqual({ status: "pending" });
  });

  it("a key cannot confirm, a device key included", async () => {
    const device = await signIn();
    const code = await openSession();
    for (const key of [OLD_KEY, device.device_key ?? ""]) {
      const res = await app.request("/v1/auth/cli/confirm", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "x-organization-id": ORG },
        body: JSON.stringify({ code }),
      });
      expect(res.status).toBe(403);
    }
    expect(await db.identity.count({ where: { userId: USER } })).toBe(1);
    expect(await poll(code)).toEqual({ status: "pending" });
  });

  it("a second Confirm by the same person is the same success: one device, one key, one set of audit rows", async () => {
    const code = await openSession();
    expect(await confirmStatus(code)).toBe(200);
    expect(await confirmStatus(code)).toBe(200);
    // And once the terminal has taken the key.
    expect((await poll(code)).status).toBe("ok");
    expect(await confirmStatus(code)).toBe(200);
    expect(await db.identity.count({ where: { userId: USER } })).toBe(1);
    expect(
      await db.identityAuthKey.count({ where: { organizationId: ORG } }),
    ).toBe(1);
    expect(await db.auditLog.count({ where: { userId: USER } })).toBe(2);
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
    expect(await confirmStatus(code)).toBe(200);
    const elsewhere = await app.request("/v1/auth/cli/confirm", {
      method: "POST",
      headers: { ...browser, "x-organization-id": OTHER_ORG },
      body: JSON.stringify({ code }),
    });
    expect(elsewhere.status).toBe(409);
    expect(await db.identity.count({ where: { userId: USER } })).toBe(1);
  });

  it("a poll after the key was revoked hands nothing out and clears the sealed copy", async () => {
    const code = await openSession();
    expect(await confirmStatus(code)).toBe(200);
    const row = await db.cliAuthSession.findUniqueOrThrow({ where: { code } });
    await db.identityAuthKey.update({
      where: { id: row.deviceKeyId ?? "" },
      data: { revokedAt: new Date() },
    });
    expect(await poll(code)).toEqual({ status: "expired" });
    expect(
      await db.cliAuthSession.findUniqueOrThrow({ where: { code } }),
    ).toMatchObject({ keyCiphertext: null, status: "expired" });
    // And it stays that way.
    expect(await poll(code)).toEqual({ status: "expired" });
  });

  it("a poll after a later sign-in on the same device replaced the key hands nothing out", async () => {
    const first = await signIn();
    const code = await openSession(
      JSON.stringify({ device_id: first.device?.id }),
    );
    expect(await confirmStatus(code)).toBe(200);
    // A third sign-in on the same device replaces the key the second made.
    await signIn({ device_id: first.device?.id });
    expect(await poll(code)).toEqual({ status: "expired" });
  });

  it("a poll after the device was signed out hands nothing out", async () => {
    const code = await openSession();
    expect(await confirmStatus(code)).toBe(200);
    const res = await app.request("/v2/me/devices", {
      method: "DELETE",
      headers: { authorization: SESSION },
    });
    expect(res.status).toBe(204);
    expect(await poll(code)).toEqual({ status: "expired" });
    expect(
      (await db.cliAuthSession.findUniqueOrThrow({ where: { code } }))
        .keyCiphertext,
    ).toBeNull();
  });

  /** Moves the end of a code's five minutes to `msAgo` before now. */
  const endCode = (code: string, msAgo: number) =>
    db.cliAuthSession.update({
      where: { code },
      data: { expiresAt: new Date(Date.now() - msAgo) },
    });

  it("a Confirm after the code's end leaves a confirmed sign-in whole: its key is still handed out once", async () => {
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
    expect((await identityCall(got.device_key)).status).toBe(200);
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
    // The key waits five minutes past the code's end, and no longer.
    await endCode(late, 6 * MINUTE_MS);
    await endCode(inTime, 4 * MINUTE_MS);

    expect(await poll(late)).toEqual({ status: "expired" });
    expect(
      await db.cliAuthSession.findUniqueOrThrow({ where: { code: late } }),
    ).toMatchObject({ status: "expired", keyCiphertext: null });
    expect(await poll(late)).toEqual({ status: "expired" });
    // Nobody may ever pick its key up: the key is revoked too.
    expect(await liveKeyOf(late)).toBe(false);
    expect(await cleanupRows()).toHaveLength(1);
    // The control: the same sign-in inside the wait is handed out.
    expect((await poll(inTime)).status).toBe("ok");
  });

  /** Whether the device key a sign-in's confirm made is still live. */
  const liveKeyOf = async (code: string) => {
    const { deviceKeyId } = await db.cliAuthSession.findUniqueOrThrow({
      where: { code },
    });
    const key = await db.identityAuthKey.findUniqueOrThrow({
      where: { id: deviceKeyId ?? "" },
    });
    return key.revokedAt === null;
  };

  /** The audit rows the clean-up wrote in ORG. */
  const cleanupRows = () =>
    db.auditLog.findMany({
      where: { systemActor: "cli-login-cleanup", organizationId: ORG },
    });

  const cleanup = async (at: Date = new Date()) => {
    const { runCliSignInCleanup } =
      await import("../services/cli-auth-service.js");
    return runCliSignInCleanup(at);
  };

  describe("the clean-up of sign-ins nobody picked up", () => {
    const MINUTE_MS = 60_000;

    it("revokes the key of a sign-in past its wait, with an audit row, and keeps the device", async () => {
      const late = await openSession();
      const inTime = await openSession();
      expect(await confirmStatus(late)).toBe(200);
      expect(await confirmStatus(inTime)).toBe(200);
      await endCode(late, 6 * MINUTE_MS);
      await endCode(inTime, 4 * MINUTE_MS);

      expect(await cleanup()).toEqual({ abandoned: 1, deleted: 0 });

      expect(
        await db.cliAuthSession.findUniqueOrThrow({ where: { code: late } }),
      ).toMatchObject({ status: "expired", keyCiphertext: null });
      expect(await liveKeyOf(late)).toBe(false);
      const [row, ...more] = await cleanupRows();
      expect(more).toEqual([]);
      const { deviceKeyId } = await db.cliAuthSession.findUniqueOrThrow({
        where: { code: late },
      });
      expect(row).toMatchObject({
        actorKind: "system",
        action: "delete",
        resource: "device-key",
        userId: null,
        metadata: { deviceKeyId, reason: "not_picked_up" },
      });
      expect(JSON.stringify(row?.metadata)).not.toContain("oc_device_");
      // The device stays: only its key goes.
      expect(await deviceNames()).toHaveLength(2);
      expect(await poll(late)).toEqual({ status: "expired" });
      // The sign-in inside its wait is left whole.
      expect(await liveKeyOf(inTime)).toBe(true);
      expect((await poll(inTime)).status).toBe("ok");
    });

    it("leaves a key a poll picked up alone", async () => {
      const code = await openSession();
      expect(await confirmStatus(code)).toBe(200);
      const got = await poll(code);
      expect(got.status).toBe("ok");
      await endCode(code, 6 * MINUTE_MS);

      expect(await cleanup()).toEqual({ abandoned: 0, deleted: 0 });
      expect((await identityCall(got.device_key)).status).toBe(200);
      expect(await cleanupRows()).toEqual([]);
    });

    it("a poll and the clean-up at the same instant: the key is either handed out or revoked, never both", async () => {
      for (let round = 0; round < 5; round += 1) {
        const code = await openSession();
        expect(await confirmStatus(code)).toBe(200);
        // The poll is inside its wait, the clean-up runs as if after it.
        const [got] = await Promise.all([
          poll(code),
          cleanup(new Date(Date.now() + 11 * MINUTE_MS)),
        ]);
        const live = await liveKeyOf(code);
        if (got.status === "ok") {
          expect(live).toBe(true);
          expect((await identityCall(got.device_key)).status).toBe(200);
        } else {
          expect(got).toEqual({ status: "expired" });
          expect(live).toBe(false);
        }
      }
    });

    it("a key a later sign-in already replaced is cleared without a second revoke or row", async () => {
      const code = await openSession();
      expect(await confirmStatus(code)).toBe(200);
      const { deviceKeyId } = await db.cliAuthSession.findUniqueOrThrow({
        where: { code },
      });
      const revokedAt = new Date(Date.now() - MINUTE_MS);
      await db.identityAuthKey.update({
        where: { id: deviceKeyId ?? "" },
        data: { revokedAt },
      });
      await endCode(code, 6 * MINUTE_MS);

      expect(await cleanup()).toEqual({ abandoned: 1, deleted: 0 });
      expect(
        await db.identityAuthKey.findUniqueOrThrow({
          where: { id: deviceKeyId ?? "" },
        }),
      ).toMatchObject({ revokedAt });
      expect(await cleanupRows()).toEqual([]);
    });

    it("deletes a sign-in an hour after its code's end, its key revoked first when nobody picked it up", async () => {
      const pending = await openSession();
      const confirmed = await openSession();
      const recent = await openSession();
      expect(await confirmStatus(confirmed)).toBe(200);
      await endCode(pending, 61 * MINUTE_MS);
      await endCode(confirmed, 61 * MINUTE_MS);
      const { deviceKeyId } = await db.cliAuthSession.findUniqueOrThrow({
        where: { code: confirmed },
      });

      expect(await cleanup()).toEqual({ abandoned: 1, deleted: 2 });
      expect(
        (await db.cliAuthSession.findMany({ select: { code: true } })).map(
          (row) => row.code,
        ),
      ).toEqual([recent]);
      expect(
        (
          await db.identityAuthKey.findUniqueOrThrow({
            where: { id: deviceKeyId ?? "" },
          })
        ).revokedAt,
      ).not.toBeNull();
    });
  });

  it("two sign-ins of one person confirmed at once each make their own device, numbered", async () => {
    const codes = [await openSession(), await openSession()];
    const statuses: Promise<number>[] = [];
    // Every confirm takes the person's devices lock first. Both wait on it
    // here, then run one behind the other.
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`devices:${ORG}:${USER}`}, 0))`;
      const holder = await backendPid(tx);
      for (const code of codes) statuses.push(confirmStatus(code));
      await waitForBlockedBy(db, holder, { count: 2 });
    });

    expect(await Promise.all(statuses)).toEqual([200, 200]);
    expect(await deviceNames()).toEqual(["Device", "Device (2)"]);
    for (const code of codes) expect((await poll(code)).status).toBe("ok");
  });

  // While a deploy rolls, a server of the release before may have written
  // the row this server reads.
  describe("a row written by the release before", () => {
    it("a sign-in it began, with no device named, confirms and polls here", async () => {
      const code = `${P}old-pending`;
      await db.cliAuthSession.create({
        data: { code, expiresAt: new Date(Date.now() + 60_000) },
      });
      expect(await confirmStatus(code)).toBe(200);
      const got = await poll(code);
      expect(got.status).toBe("ok");
      expect(got.device?.name).toBe("Device");
    });

    it("a sign-in it confirmed, with an API key sealed, is expired here: no old key is handed out", async () => {
      const { getCrypto } = await import("../providers/crypto.js");
      const { ciphertextOwner } = await import("../lib/ciphertext-owners.js");
      const code = `${P}old-confirmed`;
      const { id } = await db.cliAuthSession.create({
        data: { code, expiresAt: new Date(Date.now() + 60_000) },
        select: { id: true },
      });
      await db.cliAuthSession.update({
        where: { id },
        data: {
          status: "confirmed",
          keyCiphertext: await getCrypto().encrypt(
            JSON.stringify({ apiKey: OLD_KEY }),
            ciphertextOwner("cliAuthSession", ORG, id),
          ),
        },
      });

      const res = await app.request(`/v1/auth/cli/poll?code=${code}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "expired" });
      expect(
        await db.cliAuthSession.findUniqueOrThrow({ where: { code } }),
      ).toMatchObject({ keyCiphertext: null, status: "expired" });
      // A reload of its approval page is a refusal, not an error.
      expect(await confirmStatus(code)).toBe(409);
    });
  });

  it("a device key stops once its person left", async () => {
    const got = await signIn();
    expect((await identityCall(got.device_key)).status).toBe(200);
    await db.organizationMember.updateMany({
      where: { organizationId: ORG, userId: USER },
      data: { status: "suspended" },
    });
    expect((await identityCall(got.device_key)).status).toBe(401);
    expect(
      (
        await app.request("/v1/user", {
          headers: { authorization: `Bearer ${got.device_key ?? ""}` },
        })
      ).status,
    ).toBe(401);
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
