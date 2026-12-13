import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  deferred,
  proofDatabaseUrl,
  waitForLockWaiters,
} from "../../testing/pg-proof.js";
import { useOwnPool } from "../../testing/pg-own-pool.js";

/**
 * A person's devices on a real PostgreSQL, through the app: what
 * `onecli login` makes (one device and one device key), what signing in
 * again keeps and replaces, `/v2/me/devices` (list, rename, sign out one or
 * all), `DELETE /v2/me/device` (a device signs itself out), and what a
 * device key may do as its person: manage unless use-only, start agent
 * sessions, never approve.
 *
 * Another person in the same organization holds a device in every test, so
 * each fence is proved against rows that exist.
 *
 *   POLICY_PROOF_DATABASE_URL=postgresql://... pnpm --filter @onecli/api test
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let release: () => Promise<void> = async () => {};
/**
 * Connections held at once, at most, by one case here: 1 (the case's own
 * transaction holding a device's row) + 1 (the rename parked on it) + 1
 * (the query that watches it).
 */
const HELD_AT_ONCE = 1 + 1 + 1;
const POOL = HELD_AT_ONCE + 1;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

const P = "devroute-";
const ORG = `${P}org`;
/** A second organization the person belongs to. */
const ORG_2 = `${P}org-2`;
const ORGS = [ORG, ORG_2];
const VAULT = `${P}vault`;
const SERVICE = `${P}service`;
/** The person whose devices these are: an owner of both organizations. */
const USER = `${P}user`;
/** Another member of ORG, with a device of their own. */
const PEER = `${P}peer`;
const USERS = [USER, PEER];
const DAY_MS = 24 * 60 * 60 * 1000;
const DEVICE_KEY_SHAPE = /^oc_device_[a-z2-7]{12}_[0-9A-Za-z]{43}$/;

interface Answer {
  status: number;
  json: Record<string, unknown>;
}

/** A person's browser session, naming `org` (none: names no organization). */
const as = (userId: string, org: string | null = ORG) => ({
  authorization: `Bearer person-${userId}`,
  ...(org ? { "x-organization-id": org } : {}),
  "content-type": "application/json",
});
const bearer = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});

const call = async (
  headers: Record<string, string>,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> => {
  const res = await app.request(path, {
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

const issueOf = (answer: Answer): string | undefined =>
  (answer.json.error as { details?: { issue: string }[] } | undefined)
    ?.details?.[0]?.issue;

interface Polled {
  status: string;
  device_key: string;
  device_key_expires_at: string;
  device: { id: string; name: string };
  manages: boolean;
}

/** A whole `onecli login` of `userId` in `org`, through the routes. */
const login = async (
  asked: Record<string, unknown> = {},
  userId = USER,
  org = ORG,
): Promise<Polled> => {
  const opened = await call(
    { "content-type": "application/json" },
    "POST",
    "/v1/auth/cli/session",
    asked,
  );
  const code = String(opened.json.code);
  const confirmed = await call(
    as(userId, org),
    "POST",
    "/v1/auth/cli/confirm",
    {
      code,
    },
  );
  expect(confirmed.status).toBe(200);
  const polled = await call({}, "GET", `/v1/auth/cli/poll?code=${code}`);
  expect(polled.json.status).toBe("ok");
  return polled.json as unknown as Polled;
};

type DeviceRow = {
  id: string;
  name: string;
  organization: { id: string; name: string };
  status: string;
  manages: boolean | null;
  current: boolean;
  liveSessionCount: number;
  expiresAt: string | null;
};
const devicesOf = (answer: Answer) => answer.json.data as DeviceRow[];

const reset = async () => {
  const orgs = { in: ORGS };
  await db.cliAuthSession.deleteMany({});
  await db.auditLog.deleteMany({ where: { organizationId: orgs } });
  await db.agentSession.deleteMany({ where: { organizationId: orgs } });
  await db.secret.deleteMany({ where: { organizationId: orgs } });
  await db.identity.deleteMany({ where: { organizationId: orgs } });
  await db.managingKey.deleteMany({ where: { organizationId: orgs } });
  await db.workspace.deleteMany({ where: { organizationId: orgs } });
  await db.accessProfile.deleteMany({ where: { organizationId: orgs } });
  await db.organizationMember.deleteMany({ where: { organizationId: orgs } });
  await db.organization.deleteMany({ where: { id: orgs } });
  await db.user.deleteMany({ where: { id: { in: USERS } } });
};

/** An agent session the device started, through its key. */
const startWith = async (token: string, name: string) => {
  const res = await call(bearer(token), "POST", "/v2/agent-sessions", {
    vaultId: VAULT,
    services: [SERVICE],
    name,
  });
  expect(res.status).toBe(201);
  return String(res.json.id);
};

describe.skipIf(!PROOF_URL)("devices (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200 })),
    );
    ({ db, release } = await useOwnPool(PROOF_URL ?? "", POOL));
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    const { membershipAccessCheck } =
      await import("../../testing/membership-access-check.js");
    initSessionEnforcer(async () => null);
    app = createApiApp(
      {
        getSession: async (request) => {
          const sent = request.headers.get("authorization") ?? "";
          const userId = USERS.find((id) => sent === `Bearer person-${id}`);
          return userId
            ? { id: `${userId}-auth`, email: `${userId}@example.com` }
            : null;
        },
      },
      {
        sessionFreshness: {
          lastConfirmedAt: async () => new Date(Date.now() - 1_000),
          confirm: async () => "unsupported",
        },
        hooks: { accessCheck: membershipAccessCheck },
      },
    );
    await reset();
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    try {
      if (db) await reset();
    } finally {
      await release();
    }
  });

  beforeEach(async () => {
    await reset();
    const { vaultAccessProfileCreate } =
      await import("../../services/access-profile-service.js");
    for (const id of USERS) {
      await db.user.create({
        data: { id, email: `${id}@example.com`, externalAuthId: `${id}-auth` },
      });
    }
    for (const id of ORGS) {
      await db.organization.create({
        data: { id, name: id, slug: `${id}-slug` },
      });
    }
    for (const [organizationId, userId, role] of [
      [ORG, USER, "owner"],
      [ORG, PEER, "member"],
      [ORG_2, USER, "owner"],
    ] as const) {
      await db.organizationMember.create({
        data: {
          organizationId,
          userId,
          userEmail: `${userId}@example.com`,
          role,
        },
      });
    }
    await db.workspace.create({
      data: {
        id: VAULT,
        name: VAULT,
        slug: VAULT,
        organizationId: ORG,
        createdByUserId: USER,
        accessProfile: vaultAccessProfileCreate(ORG),
      },
    });
    await db.secret.create({
      data: {
        id: SERVICE,
        name: SERVICE,
        type: "generic",
        encryptedValue: "stored-value-d3v1",
        hostPattern: "service.example.com",
        scope: "workspace",
        workspaceId: VAULT,
        organizationId: ORG,
      },
    });
    // The bystander: another person's device in the same organization.
    await login({ device_name: "peer-laptop" }, PEER);
  });

  describe("onecli login", () => {
    it("makes one device and one device key of 90 days that may manage", async () => {
      const got = await login({ device_name: "laptop", kind: "claude" });
      expect(got.device_key).toMatch(DEVICE_KEY_SHAPE);
      expect(got.manages).toBe(true);
      const keys = await db.identityAuthKey.findMany({
        where: { identityId: got.device.id },
      });
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatchObject({
        permissions: ["manage"],
        agentKind: "claude",
        revokedAt: null,
      });
      const days =
        ((keys[0]?.expiresAt.getTime() ?? 0) -
          (keys[0]?.createdAt.getTime() ?? 0)) /
        DAY_MS;
      expect(days).toBeCloseTo(90, 3);
      // No API key.
      expect(await db.managingKey.count({ where: { userId: USER } })).toBe(0);
    });

    it("with --use-only makes a key with no rights", async () => {
      const got = await login({ use_only: true });
      expect(got.manages).toBe(false);
      expect(
        await db.identityAuthKey.findFirstOrThrow({
          where: { identityId: got.device.id },
          select: { permissions: true },
        }),
      ).toEqual({ permissions: [] });
    });

    it("signing in again on the same device keeps it and revokes every earlier key", async () => {
      const first = await login({ device_name: "laptop" });
      const second = await login({ device_id: first.device.id });
      const third = await login({ device_id: first.device.id });
      expect(third.device).toEqual(first.device);
      expect(second.device).toEqual(first.device);
      const keys = await db.identityAuthKey.findMany({
        where: { identityId: first.device.id },
        orderBy: { createdAt: "asc" },
        select: { revokedAt: true },
      });
      expect(keys.map((key) => key.revokedAt === null)).toEqual([
        false,
        false,
        true,
      ]);
      for (const [token, status] of [
        [first.device_key, 401],
        [second.device_key, 401],
        [third.device_key, 200],
      ] as const) {
        expect((await call(bearer(token), "GET", "/v2/identity")).status).toBe(
          status,
        );
      }
      // The sessions an earlier key started keep running.
    });

    it("a session an earlier key started keeps running after the device signs in again", async () => {
      const first = await login({ device_name: "laptop" });
      const session = await startWith(first.device_key, "earlier");
      await login({ device_id: first.device.id });
      expect(
        (await db.agentSession.findUniqueOrThrow({ where: { id: session } }))
          .endedAt,
      ).toBeNull();
    });

    it("never reuses a paused device", async () => {
      const first = await login({ device_name: "laptop" });
      await db.identity.update({
        where: { id: first.device.id },
        data: { disabledAt: new Date() },
      });
      const again = await login({
        device_id: first.device.id,
        device_name: "laptop",
      });
      expect(again.device.id).not.toBe(first.device.id);
      expect(again.device.name).toBe("laptop (2)");
      // The paused one is listed as paused, and works nowhere.
      const list = devicesOf(await call(as(USER), "GET", "/v2/me/devices"));
      expect(list.find((row) => row.id === first.device.id)?.status).toBe(
        "paused",
      );
      expect(
        (await call(bearer(first.device_key), "GET", "/v2/me/devices")).status,
      ).toBe(401);
    });

    it("numbers the names a person's live devices hold, and a signed-out device frees its name", async () => {
      const a = await login({ device_name: "mbp" });
      const b = await login({ device_name: "mbp" });
      const c = await login({ device_name: "mbp" });
      expect([a, b, c].map((got) => got.device.name)).toEqual([
        "mbp",
        "mbp (2)",
        "mbp (3)",
      ]);
      // Another person's device name is not theirs to number around.
      expect((await login({ device_name: "peer-laptop" })).device.name).toBe(
        "peer-laptop",
      );
      expect(
        (await call(as(USER), "DELETE", `/v2/me/devices/${b.device.id}`))
          .status,
      ).toBe(204);
      expect((await login({ device_name: "mbp" })).device.name).toBe("mbp (2)");
    });
  });

  describe("/v2/me/devices", () => {
    it("lists the person's devices newest first: every organization for a session that names none, one for a key", async () => {
      const here = await login({ device_name: "here" });
      const there = await login({ device_name: "there" }, USER, ORG_2);
      const all = await call(as(USER, null), "GET", "/v2/me/devices");
      expect(all.status).toBe(200);
      expect(
        devicesOf(all).map((row) => [row.name, row.organization.id]),
      ).toEqual([
        ["there", ORG_2],
        ["here", ORG],
      ]);
      const named = await call(as(USER, ORG), "GET", "/v2/me/devices");
      expect(devicesOf(named).map((row) => row.id)).toEqual([here.device.id]);
      // A device key reaches its organization, and is told which is itself.
      const byKey = devicesOf(
        await call(bearer(here.device_key), "GET", "/v2/me/devices"),
      );
      expect(byKey).toEqual([
        expect.objectContaining({
          id: here.device.id,
          status: "signed_in",
          manages: true,
          current: true,
          expiresAt: here.device_key_expires_at,
        }),
      ]);
      expect(
        devicesOf(await call(as(USER, ORG_2), "GET", "/v2/me/devices"))[0],
      ).toMatchObject({ id: there.device.id, current: false });
    });

    it("shows a device whose key was replaced elsewhere as signed out, with no rights", async () => {
      const got = await login({ device_name: "laptop" });
      await db.identityAuthKey.updateMany({
        where: { identityId: got.device.id },
        data: { revokedAt: new Date() },
      });
      const [row] = devicesOf(await call(as(USER), "GET", "/v2/me/devices"));
      expect(row).toMatchObject({
        id: got.device.id,
        status: "signed_out",
        manages: null,
        expiresAt: null,
      });
    });

    it("renames a device, with one audit row; a taken name is 409; another person's device is 404", async () => {
      const mine = await login({ device_name: "old" });
      await login({ device_name: "taken" });
      const renamed = await call(
        as(USER),
        "PATCH",
        `/v2/me/devices/${mine.device.id}`,
        { name: "new" },
      );
      expect([renamed.status, renamed.json.name]).toEqual([200, "new"]);
      const taken = await call(
        as(USER),
        "PATCH",
        `/v2/me/devices/${mine.device.id}`,
        { name: "taken" },
      );
      expect([taken.status, issueOf(taken)]).toEqual([409, "name_taken"]);
      const rows = await db.auditLog.findMany({
        where: { organizationId: ORG, resource: "device", action: "update" },
      });
      expect(rows.map((row) => row.metadata)).toEqual([
        { deviceId: mine.device.id, name: "new", previousName: "old" },
      ]);

      const peers = await db.identity.findFirstOrThrow({
        where: { userId: PEER, organizationId: ORG },
      });
      for (const [method, body] of [
        ["PATCH", { name: "mine now" }],
        ["DELETE", undefined],
      ] as const) {
        const res = await call(
          as(USER),
          method,
          `/v2/me/devices/${peers.id}`,
          body,
        );
        expect([method, res.status]).toEqual([method, 404]);
      }
      expect(
        await db.identity.findUniqueOrThrow({ where: { id: peers.id } }),
      ).toMatchObject({ name: "peer-laptop", deletedAt: null });
    });

    it("a rename waits for the device's row: it takes the row lock", async () => {
      const mine = await login({ device_name: "locked" });
      const holding = deferred();
      const hold = deferred();
      const holder = db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM identities WHERE id = ${mine.device.id} FOR UPDATE`;
          holding.release();
          await hold.promise;
        },
        { timeout: 15_000 },
      );
      await holding.promise;
      const renamed = call(
        as(USER),
        "PATCH",
        `/v2/me/devices/${mine.device.id}`,
        { name: "after" },
      );
      const settled = renamed.then(
        () => undefined,
        () => undefined,
      );
      try {
        await waitForLockWaiters(db, {
          queryLike: "%FROM identities%FOR UPDATE%",
          timeoutMs: 3_000,
        });
      } finally {
        hold.release();
        await holder;
        await settled;
      }
      expect((await renamed).status).toBe(200);
      expect(
        (await db.identity.findUniqueOrThrow({ where: { id: mine.device.id } }))
          .name,
      ).toBe("after");
    });

    it("signs out one device: its key stops, its sessions end, it is removed", async () => {
      const mine = await login({ device_name: "laptop" });
      const session = await startWith(mine.device_key, "running");
      expect(
        (await call(as(USER), "DELETE", `/v2/me/devices/${mine.device.id}`))
          .status,
      ).toBe(204);
      expect(
        (await call(bearer(mine.device_key), "GET", "/v2/identity")).status,
      ).toBe(401);
      expect(
        (await db.agentSession.findUniqueOrThrow({ where: { id: session } }))
          .endedAt,
      ).toBeInstanceOf(Date);
      expect(
        (await call(as(USER), "DELETE", `/v2/me/devices/${mine.device.id}`))
          .status,
      ).toBe(404);
    });

    it("DELETE /v2/me/devices signs out every device in every organization, one audit row each, and ends their sessions", async () => {
      const here = await login({ device_name: "here" });
      const also = await login({ device_name: "also" });
      const there = await login({ device_name: "there" }, USER, ORG_2);
      const sessions = [
        await startWith(here.device_key, "a"),
        await startWith(also.device_key, "b"),
      ];
      const res = await call(as(USER, null), "DELETE", "/v2/me/devices");
      expect(res.status).toBe(204);

      expect(
        await db.identity.count({
          where: { userId: USER, deletedAt: null },
        }),
      ).toBe(0);
      for (const got of [here, also, there]) {
        expect(
          (await call(bearer(got.device_key), "GET", "/v2/identity")).status,
        ).toBe(401);
      }
      expect(
        await db.agentSession.count({
          where: { id: { in: sessions }, endedAt: null },
        }),
      ).toBe(0);
      const rows = await db.auditLog.findMany({
        where: {
          organizationId: { in: ORGS },
          resource: "device",
          action: "delete",
        },
        select: { organizationId: true, userId: true, metadata: true },
      });
      expect(
        rows
          .map((row) => [
            row.organizationId,
            row.userId,
            (row.metadata as { name: string }).name,
            (row.metadata as { via: string }).via,
          ])
          .sort(),
      ).toEqual(
        [
          [ORG, USER, "also", "person"],
          [ORG, USER, "here", "person"],
          [ORG_2, USER, "there", "person"],
        ].sort(),
      );
      const ended = await db.auditLog.findMany({
        where: {
          organizationId: ORG,
          resource: "agent-session",
          action: "delete",
        },
        select: { metadata: true },
      });
      expect(
        ended.map((row) => (row.metadata as { reason: string }).reason),
      ).toEqual(["device_signed_out", "device_signed_out"]);
      // The other person's device is untouched.
      expect(
        await db.identity.count({ where: { userId: PEER, deletedAt: null } }),
      ).toBe(1);
      // With no device left it still answers 204.
      expect(
        (await call(as(USER, null), "DELETE", "/v2/me/devices")).status,
      ).toBe(204);
    });

    it("DELETE /v2/me/devices with a key signs out only that organization's devices", async () => {
      const here = await login({ device_name: "here" });
      const there = await login({ device_name: "there" }, USER, ORG_2);
      expect(
        (await call(bearer(here.device_key), "DELETE", "/v2/me/devices"))
          .status,
      ).toBe(204);
      expect(
        (await call(bearer(there.device_key), "GET", "/v2/identity")).status,
      ).toBe(200);
    });
  });

  describe("DELETE /v2/me/device", () => {
    it("a device signs itself out with its own key, a use-only one too", async () => {
      const mine = await login({ device_name: "laptop", use_only: true });
      const other = await login({ device_name: "other" });
      const session = await startWith(mine.device_key, "mine");
      expect(
        (await call(bearer(mine.device_key), "DELETE", "/v2/me/device")).status,
      ).toBe(204);
      expect(
        await db.identity.findUniqueOrThrow({ where: { id: mine.device.id } }),
      ).toMatchObject({ deletedAt: expect.any(Date) });
      expect(
        (await db.agentSession.findUniqueOrThrow({ where: { id: session } }))
          .endedAt,
      ).toBeInstanceOf(Date);
      const [row] = await db.auditLog.findMany({
        where: { organizationId: ORG, resource: "device", action: "delete" },
        select: { userId: true, metadata: true },
      });
      expect(row).toMatchObject({
        userId: USER,
        metadata: { deviceId: mine.device.id, via: "device" },
      });
      // Only itself.
      expect(
        (await call(bearer(other.device_key), "GET", "/v2/identity")).status,
      ).toBe(200);
      // Signed out, its key is a bad key.
      expect(
        (await call(bearer(mine.device_key), "DELETE", "/v2/me/device")).status,
      ).toBe(401);
    });

    it("refuses a machine's auth key, and a person's session", async () => {
      const machine = await call(
        as(USER),
        "POST",
        `/v2/vaults/${VAULT}/machines`,
        { name: "ci" },
      );
      const key = await call(
        as(USER),
        "POST",
        `/v2/machines/${String(machine.json.id)}/auth-keys`,
        { name: "k" },
      );
      const refused = await call(
        bearer(String(key.json.key)),
        "DELETE",
        "/v2/me/device",
      );
      expect(refused.status).toBe(403);
      expect((refused.json.error as { code: string }).code).toBe("forbidden");
      expect(
        (await call(as(USER), "DELETE", "/v2/me/device")).status,
      ).toBeGreaterThanOrEqual(400);
      expect(
        await db.identity.findUniqueOrThrow({
          where: { id: String(machine.json.id) },
        }),
      ).toMatchObject({ deletedAt: null });
    });
  });

  describe("what a device key may do as its person", () => {
    it("a use-only key is refused on a manage route with key_permission, and starts sessions", async () => {
      const got = await login({ use_only: true });
      const refused = await call(
        bearer(got.device_key),
        "POST",
        `/v2/vaults/${VAULT}/machines`,
        { name: "nope" },
      );
      expect([refused.status, issueOf(refused)]).toEqual([
        403,
        "key_permission",
      ]);
      const rename = await call(
        bearer(got.device_key),
        "PATCH",
        `/v2/me/devices/${got.device.id}`,
        { name: "nope" },
      );
      expect([rename.status, issueOf(rename)]).toEqual([403, "key_permission"]);
      expect(await db.identity.count({ where: { vaultId: VAULT } })).toBe(0);
      // Control: a key that may manage makes the machine, and the audit
      // row names the device key it came with.
      const manager = await login({ device_name: "manager" });
      const made = await call(
        bearer(manager.device_key),
        "POST",
        `/v2/vaults/${VAULT}/machines`,
        { name: "yes" },
      );
      expect(made.status).toBe(201);
      const managerKey = await db.identityAuthKey.findFirstOrThrow({
        where: { identityId: manager.device.id, revokedAt: null },
        select: { id: true },
      });
      const row = await db.auditLog.findFirstOrThrow({
        where: { organizationId: ORG, resource: "identity", action: "create" },
        select: { metadata: true },
      });
      expect(row.metadata).toMatchObject({
        identityId: made.json.id,
        viaDeviceKeyId: managerKey.id,
      });
      expect(row.metadata).not.toHaveProperty("viaKeyId");

      const session = await startWith(got.device_key, "use-only");
      expect(
        await db.agentSession.findUniqueOrThrow({ where: { id: session } }),
      ).toMatchObject({
        startedVia: "identity",
        startedByIdentityId: got.device.id,
      });
    });

    it("never approves: refused on the approve routes, whatever it may manage", async () => {
      const manager = await login({ device_name: "manager" });
      const res = await call(
        bearer(manager.device_key),
        "GET",
        "/v2/approvals",
      );
      expect([res.status, issueOf(res)]).toEqual([403, "key_permission"]);
      // Control: its person, signed in, is not refused.
      expect((await call(as(USER), "GET", "/v2/approvals")).status).not.toBe(
        403,
      );
    });

    it("cannot make a key or confirm a login: those need a signed-in browser", async () => {
      const manager = await login({ device_name: "manager" });
      const res = await call(bearer(manager.device_key), "POST", "/v2/keys", {
        name: "made-by-device",
        permissions: ["manage"],
      });
      expect([res.status, issueOf(res)]).toEqual([403, "session_required"]);
      expect(await db.managingKey.count({ where: { userId: USER } })).toBe(0);
    });
  });

  it("a departed member's devices are removed with their keys, and nobody else's", async () => {
    const mine = await login({ device_name: "laptop" });
    const peers = await login({ device_name: "second" }, PEER);
    const { removeMember } = await import("../../services/team-service.js");
    await removeMember(ORG, PEER, { revokeIdentity: false });
    expect(
      await db.identity.count({ where: { userId: PEER, deletedAt: null } }),
    ).toBe(0);
    expect(
      (await call(bearer(peers.device_key), "GET", "/v2/identity")).status,
    ).toBe(401);
    expect(
      await db.identityAuthKey.count({
        where: { identity: { userId: PEER }, revokedAt: null },
      }),
    ).toBe(0);
    // The person who stays keeps theirs.
    expect(
      (await call(bearer(mine.device_key), "GET", "/v2/identity")).status,
    ).toBe(200);
  });
});
