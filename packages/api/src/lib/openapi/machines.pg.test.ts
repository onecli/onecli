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
import { oldKeyToken, seedOldKey } from "../../testing/old-key.js";
import { useOwnPool } from "../../testing/pg-own-pool.js";
import { whileRefusingAuditRows } from "../../testing/pg-refuse-audit-rows.js";

/**
 * `/v2` machine identities and their auth keys on a real PostgreSQL,
 * through the app: who may read and change a machine, what an auth key is
 * and when it stops, what a delete takes with it, and that a person's
 * device is never reached through a machine route.
 *
 * Another organization holds a vault, a machine and a device in every
 * test, so each fence is proved against rows that exist.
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
 * transaction holding a write) + 1 (the start parked on its row) + 2 (the
 * notes of the key's and the identity's last use, parked on the same rows)
 * + 1 (the query that watches the start).
 */
const HELD_AT_ONCE = 1 + 1 + 2 + 1;
/** This file's pool: what is held at once, and one for the app's reads. */
const POOL = HELD_AT_ONCE + 1;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let authKeys: typeof import("../../services/auth-key-service.js");
let identities: typeof import("../../services/identity-service.js");

const P = "idroute-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const ORGS = [ORG, OTHER_ORG];
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const OTHER_VAULT = `${P}other-vault`;
/** The organization's owner: an admin of everything in it. */
const OWNER = `${P}owner`;
/** A member who owns VAULT (manages it). */
const MANAGER = `${P}manager`;
/** A member VAULT is shared with (uses it). */
const MEMBER = `${P}member`;
/** A member no vault is shared with. */
const OUTSIDER = `${P}outsider`;
const OTHER_USER = `${P}other-user`;
const USERS = [OWNER, MANAGER, MEMBER, OUTSIDER, OTHER_USER];
const OTHER_IDENTITY = `${P}other-identity`;
const OTHER_DEVICE = `${P}other-device`;
const DAY = 24 * 60 * 60 * 1000;

const as = (userId: string, organizationId = ORG) => ({
  authorization: `Bearer person-${userId}`,
  "x-organization-id": organizationId,
  "content-type": "application/json",
});
const bearer = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});

interface Answer {
  status: number;
  json: Record<string, unknown>;
}

const call = async (
  headers: Record<string, string>,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> => {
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

const issueOf = (answer: Answer): string | undefined =>
  (answer.json.error as { details?: { issue: string }[] } | undefined)
    ?.details?.[0]?.issue;

const dataOf = (answer: Answer) =>
  answer.json.data as { id: string; name: string; canChange: boolean }[];

/** A vault's identity, made through the API by the owner. */
const makeIdentity = async (name = "ci-runner", vaultId = VAULT) => {
  const made = await call(as(OWNER), "POST", `/vaults/${vaultId}/machines`, {
    name,
  });
  expect(made.status).toBe(201);
  return String(made.json.id);
};

/** An auth key of a vault's identity, made through the API by the owner. */
const makeAuthKey = async (identityId: string, name = "first") => {
  const made = await call(
    as(OWNER),
    "POST",
    `/machines/${identityId}/auth-keys`,
    { name },
  );
  expect(made.status).toBe(201);
  return { id: String(made.json.id), token: String(made.json.key) };
};

/** A device of a person and its device key, as `onecli login` signs one
 *  in: no machine route makes one. */
const seedDevice = async (
  userId: string,
  name = "laptop",
  organizationId = ORG,
  id?: string,
) => {
  if (id) {
    // A device the person already had, so its id is known to the test.
    await db.identity.create({
      data: { id, organizationId, userId, name, createdByUserId: userId },
    });
  }
  const { signInDeviceInTx } = await import("../../services/device-service.js");
  const signedIn = await db.$transaction((tx) =>
    signInDeviceInTx(
      tx,
      {
        organizationId,
        userId,
        deviceId: id ?? null,
        deviceName: name,
        agentKind: null,
        useOnly: false,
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

let planted = 0;
/** A live session an identity started, as the start writes it. */
const seedSession = async (
  identityId: string,
  authKeyId: string,
  vaultId = VAULT,
) => {
  planted += 1;
  const row = await db.agentSession.create({
    data: {
      organizationId: ORG,
      vaultId,
      name: `by-identity-${planted}`,
      tokenId: `${P}tok${planted}`.padEnd(12, "0"),
      secretHash: `${P}hash-${planted}-${identityId}`,
      startedVia: "identity",
      startedByIdentityId: identityId,
      startedByAuthKeyId: authKeyId,
      expiresAt: new Date(Date.now() + DAY),
    },
    select: { id: true },
  });
  return row.id;
};

const endedAt = async (sessionId: string) =>
  (await db.agentSession.findUniqueOrThrow({ where: { id: sessionId } }))
    .endedAt;

const auditRows = (resource: string) =>
  db.auditLog.findMany({
    where: { organizationId: ORG, resource },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

const reset = async () => {
  const orgs = { in: ORGS };
  await db.auditLog.deleteMany({ where: { organizationId: orgs } });
  await db.idempotencyKey.deleteMany({ where: { organizationId: orgs } });
  await db.agentSession.deleteMany({ where: { organizationId: orgs } });
  await db.secret.deleteMany({ where: { organizationId: orgs } });
  await db.appConnection.deleteMany({ where: { organizationId: orgs } });
  await db.identity.deleteMany({ where: { organizationId: orgs } });
  await db.managingKey.deleteMany({ where: { organizationId: orgs } });
  await db.workspace.deleteMany({ where: { organizationId: orgs } });
  await db.accessProfile.deleteMany({ where: { organizationId: orgs } });
  await db.organizationMember.deleteMany({ where: { organizationId: orgs } });
  await db.organization.deleteMany({ where: { id: orgs } });
  await db.user.deleteMany({ where: { id: { in: USERS } } });
};

describe.skipIf(!PROOF_URL)("machine routes (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200 })),
    );
    ({ db, release } = await useOwnPool(PROOF_URL ?? "", POOL));
    authKeys = await import("../../services/auth-key-service.js");
    identities = await import("../../services/identity-service.js");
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
        hooks: { accessCheck: membershipAccessCheck },
      },
    );
    await reset();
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

  beforeEach(async () => {
    await reset();
    const { vaultAccessProfileCreate } =
      await import("../../services/access-profile-service.js");
    const { shareVaults } =
      await import("../../testing/membership-access-check.js");
    for (const id of USERS) {
      await db.user.create({
        data: {
          id,
          email: `${id}@example.com`,
          externalAuthId: `${id}-auth`,
          name: id === MEMBER ? "Mem Ber" : null,
        },
      });
    }
    for (const id of ORGS) {
      await db.organization.create({
        data: { id, name: id, slug: `${id}-slug` },
      });
    }
    for (const [organizationId, userId, role] of [
      [ORG, OWNER, "owner"],
      [ORG, MANAGER, "member"],
      [ORG, MEMBER, "member"],
      [ORG, OUTSIDER, "member"],
      [OTHER_ORG, OTHER_USER, "owner"],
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
    for (const [id, organizationId] of [
      [VAULT, ORG],
      [VAULT_2, ORG],
      [OTHER_VAULT, OTHER_ORG],
    ] as const) {
      await db.workspace.create({
        data: {
          id,
          name: id,
          slug: id,
          organizationId,
          accessProfile: vaultAccessProfileCreate(organizationId),
        },
      });
    }
    await shareVaults([
      { workspaceId: VAULT, userId: MANAGER, role: "owner" },
      { workspaceId: VAULT, userId: MEMBER, role: "member" },
    ]);
    await db.identity.create({
      data: {
        id: OTHER_IDENTITY,
        organizationId: OTHER_ORG,
        vaultId: OTHER_VAULT,
        name: "theirs",
      },
    });
    await seedDevice(OTHER_USER, "their-laptop", OTHER_ORG, OTHER_DEVICE);
  });

  describe("making a machine", () => {
    it("answers the identity, with who made it and that the maker may change it", async () => {
      const made = await call(
        as(MANAGER),
        "POST",
        `/vaults/${VAULT}/machines`,
        { name: "  ci-runner ", description: "Runs the nightly job" },
      );
      expect(made.status).toBe(201);
      expect(made.json).toMatchObject({
        name: "ci-runner",
        description: "Runs the nightly job",
        vaultId: VAULT,
        paused: false,
        lastUsedAt: null,
        authKeyCount: 0,
        liveSessionCount: 0,
        createdBy: { person: `${MANAGER}@example.com`, keyName: null },
        canChange: true,
      });
      // A machine is a machine: no kind, no person who owns it.
      expect(Object.keys(made.json)).not.toContain("kind");
      expect(Object.keys(made.json)).not.toContain("owner");
      const rows = await auditRows("identity");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: "create",
        workspaceId: VAULT,
        userId: MANAGER,
        actorKind: "user",
        metadata: { identityId: made.json.id, name: "ci-runner" },
      });
    });

    it("is for who manages the vault: 403 for who only uses it or cannot, 404 for another organization's", async () => {
      const body = { name: "x" };
      const path = `/vaults/${VAULT}/machines`;
      expect((await call(as(MEMBER), "POST", path, body)).status).toBe(403);
      expect((await call(as(OUTSIDER), "POST", path, body)).status).toBe(403);
      expect(
        (await call(as(OWNER), "POST", `/vaults/${OTHER_VAULT}/machines`, body))
          .status,
      ).toBe(404);
      expect(await db.identity.count({ where: { organizationId: ORG } })).toBe(
        0,
      );
      expect(await db.identity.count({ where: { vaultId: OTHER_VAULT } })).toBe(
        1,
      );
    });

    it("refuses a field it does not know, so nobody believes a device was made", async () => {
      for (const extra of [
        { kind: "computer" },
        { userId: MEMBER },
        { vaultId: VAULT_2 },
      ]) {
        const res = await call(as(OWNER), "POST", `/vaults/${VAULT}/machines`, {
          name: "x",
          ...extra,
        });
        expect(res.status).toBe(422);
      }
      expect((await call(as(OWNER), "POST", "/computers", {})).status).toBe(
        404,
      );
      expect(await db.identity.count({ where: { organizationId: ORG } })).toBe(
        0,
      );
    });

    it("keeps to the limits: a name of 1 to 64, a description up to 200", async () => {
      const path = `/vaults/${VAULT}/machines`;
      for (const body of [
        {},
        { name: "   " },
        { name: "n".repeat(65) },
        { name: "ok", description: "d".repeat(201) },
      ]) {
        expect((await call(as(OWNER), "POST", path, body)).status).toBe(422);
      }
      const edge = await call(as(OWNER), "POST", path, {
        name: "n".repeat(64),
        description: "d".repeat(200),
      });
      expect(edge.status).toBe(201);
    });

    it("refuses a name a live identity of the vault holds, and frees it when that one is deleted", async () => {
      const first = await makeIdentity("deploy");
      const again = await call(as(OWNER), "POST", `/vaults/${VAULT}/machines`, {
        name: "deploy",
      });
      expect([again.status, issueOf(again)]).toEqual([409, "name_taken"]);
      // Another vault may hold the same name.
      await makeIdentity("deploy", VAULT_2);
      expect(
        (await call(as(OWNER), "DELETE", `/machines/${first}`)).status,
      ).toBe(204);
      await makeIdentity("deploy");
    });

    it("takes an Idempotency-Key: the same call again answers the first identity", async () => {
      const headers = { ...as(OWNER), "idempotency-key": "make-once-1" };
      const path = `/vaults/${VAULT}/machines`;
      const first = await call(headers, "POST", path, { name: "once" });
      const second = await call(headers, "POST", path, { name: "once" });
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(second.json.id).toBe(first.json.id);
      expect(await db.identity.count({ where: { vaultId: VAULT } })).toBe(1);
    });

    it("says which API key made it, by name, and refuses a key without manage", async () => {
      const key = await call(as(OWNER), "POST", "/keys", {
        name: "terraform",
        permissions: ["manage"],
      });
      const approve = await call(as(OWNER), "POST", "/keys", {
        name: "answers",
        permissions: ["approve"],
      });
      const path = `/vaults/${VAULT}/machines`;
      expect(
        (
          await call(bearer(String(approve.json.key)), "POST", path, {
            name: "x",
          })
        ).status,
      ).toBe(403);
      const made = await call(bearer(String(key.json.key)), "POST", path, {
        name: "by-key",
      });
      expect(made.status).toBe(201);
      expect(made.json.createdBy).toEqual({
        person: `${OWNER}@example.com`,
        keyName: "terraform",
        left: false,
      });
      expect(JSON.stringify(made.json)).not.toContain(String(key.json.id));
    });
  });

  describe("reading", () => {
    it("lists a vault's identities newest first, for whoever can use the vault", async () => {
      const first = await makeIdentity("first");
      const second = await makeIdentity("second");
      await makeIdentity("elsewhere", VAULT_2);
      for (const [who, canChange] of [
        [OWNER, true],
        [MANAGER, true],
        [MEMBER, false],
      ] as const) {
        const list = await call(as(who), "GET", `/vaults/${VAULT}/machines`);
        expect(list.status).toBe(200);
        expect(dataOf(list).map((row) => row.id)).toEqual([second, first]);
        expect(dataOf(list).map((row) => row.canChange)).toEqual([
          canChange,
          canChange,
        ]);
        const one = await call(as(who), "GET", `/machines/${first}`);
        expect([one.status, one.json.canChange]).toEqual([200, canChange]);
      }
    });

    it("pages the list", async () => {
      const ids = [];
      for (const name of ["a", "b", "c"]) ids.push(await makeIdentity(name));
      const path = `/vaults/${VAULT}/machines?limit=2`;
      const first = await call(as(OWNER), "GET", path);
      expect(dataOf(first).map((row) => row.name)).toEqual(["c", "b"]);
      const next = await call(
        as(OWNER),
        "GET",
        `${path}&cursor=${encodeURIComponent(String(first.json.nextCursor))}`,
      );
      expect(dataOf(next).map((row) => row.name)).toEqual(["a"]);
      expect(next.json.nextCursor).toBeNull();
    });

    it("refuses a vault's cursor on another vault's list", async () => {
      for (const name of ["a", "b", "c"]) await makeIdentity(name);
      for (const name of ["d", "e", "f"]) await makeIdentity(name, VAULT_2);
      const first = await call(
        as(OWNER),
        "GET",
        `/vaults/${VAULT}/machines?limit=2`,
      );
      const cursor = encodeURIComponent(String(first.json.nextCursor));
      const elsewhere = await call(
        as(OWNER),
        "GET",
        `/vaults/${VAULT_2}/machines?limit=2&cursor=${cursor}`,
      );
      expect([elsewhere.status, elsewhere.json.error]).toMatchObject([
        400,
        { code: "bad_request" },
      ]);
    });

    it("answers 404 for an identity the caller cannot reach, as for one that does not exist", async () => {
      const mine = await makeIdentity();
      const onVault2 = await makeIdentity("two", VAULT_2);
      const answers = [
        await call(as(OUTSIDER), "GET", `/machines/${mine}`),
        await call(as(MEMBER), "GET", `/machines/${onVault2}`),
        await call(as(OWNER), "GET", `/machines/${OTHER_IDENTITY}`),
        await call(as(OWNER), "GET", `/machines/${OTHER_DEVICE}`),
        await call(as(OWNER), "GET", "/machines/no-such-identity"),
        await call(as(OUTSIDER), "GET", `/machines/${mine}/auth-keys`),
        await call(as(OWNER), "PATCH", `/machines/${OTHER_IDENTITY}`, {
          paused: true,
        }),
        await call(as(OWNER), "DELETE", `/machines/${OTHER_IDENTITY}`),
        await call(as(OWNER), "POST", `/machines/${OTHER_IDENTITY}/auth-keys`, {
          name: "x",
        }),
      ];
      expect(answers.map((answer) => answer.status)).toEqual(
        answers.map(() => 404),
      );
      // One body for all of them.
      expect(
        new Set(
          answers.map(
            (answer) => (answer.json.error as { message: string }).message,
          ),
        ).size,
      ).toBe(1);
      expect(
        await db.identity.findUniqueOrThrow({ where: { id: OTHER_IDENTITY } }),
      ).toMatchObject({ disabledAt: null, deletedAt: null });
    });

    it("lists a vault as every list under a vault: 404 for another organization's, 403 for one you cannot use", async () => {
      expect(
        (await call(as(OWNER), "GET", `/vaults/${OTHER_VAULT}/machines`))
          .status,
      ).toBe(404);
      expect(
        (await call(as(OUTSIDER), "GET", `/vaults/${VAULT}/machines`)).status,
      ).toBe(403);
    });
  });

  describe("changing", () => {
    it("renames and describes, for who manages the vault only", async () => {
      const id = await makeIdentity("old");
      expect(
        (await call(as(MEMBER), "PATCH", `/machines/${id}`, { name: "x" }))
          .status,
      ).toBe(403);
      const changed = await call(as(MANAGER), "PATCH", `/machines/${id}`, {
        name: "new",
        description: "now described",
      });
      expect(changed.status).toBe(200);
      expect(changed.json).toMatchObject({
        id,
        name: "new",
        description: "now described",
      });
      const cleared = await call(as(MANAGER), "PATCH", `/machines/${id}`, {
        description: null,
      });
      expect(cleared.json.description).toBeNull();
      const rows = await auditRows("identity");
      expect(rows.at(-2)).toMatchObject({
        action: "update",
        workspaceId: VAULT,
        userId: MANAGER,
        metadata: { identityId: id, name: "new", previousName: "old" },
      });
    });

    it("answers a change that sets nothing with the identity as it is, and one row", async () => {
      const id = await makeIdentity("same");
      const before = await db.identity.findUniqueOrThrow({ where: { id } });
      const changed = await call(as(MANAGER), "PATCH", `/machines/${id}`, {});
      expect(changed.status).toBe(200);
      expect(changed.json).toMatchObject({ id, name: "same", paused: false });
      expect(await db.identity.findUniqueOrThrow({ where: { id } })).toEqual(
        before,
      );
      const rows = (await auditRows("identity")).filter(
        (row) => row.action === "update",
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.metadata).toEqual({
        identityId: id,
        name: "same",
        viaKeyId: null,
      });
    });

    it("refuses a rename onto a live name of the same vault, and an unknown field", async () => {
      const id = await makeIdentity("one");
      await makeIdentity("two");
      const taken = await call(as(OWNER), "PATCH", `/machines/${id}`, {
        name: "two",
      });
      expect([taken.status, issueOf(taken)]).toEqual([409, "name_taken"]);
      expect(
        (
          await call(as(OWNER), "PATCH", `/machines/${id}`, {
            vaultId: VAULT_2,
          })
        ).status,
      ).toBe(422);
    });

    it("pauses: its auth keys are told so, and work again when it is turned on", async () => {
      const id = await makeIdentity();
      const { token } = await makeAuthKey(id);
      expect((await call(bearer(token), "GET", "/identity")).status).toBe(200);

      const paused = await call(as(OWNER), "PATCH", `/machines/${id}`, {
        paused: true,
      });
      expect(paused.json.paused).toBe(true);
      const refused = await call(bearer(token), "GET", "/identity");
      expect([refused.status, issueOf(refused)]).toEqual([
        403,
        "identity_paused",
      ]);
      // Pausing again keeps the first time, and says nothing changed.
      const at = (await db.identity.findUniqueOrThrow({ where: { id } }))
        .disabledAt;
      await call(as(OWNER), "PATCH", `/machines/${id}`, { paused: true });
      expect(
        (await db.identity.findUniqueOrThrow({ where: { id } })).disabledAt,
      ).toEqual(at);

      const on = await call(as(OWNER), "PATCH", `/machines/${id}`, {
        paused: false,
      });
      expect(on.json.paused).toBe(false);
      expect((await call(bearer(token), "GET", "/identity")).status).toBe(200);
      const metadata = (await auditRows("identity"))
        .filter((row) => row.action === "update")
        .map((row) => (row.metadata as { paused?: boolean }).paused);
      expect(metadata).toEqual([true, undefined, false]);
    });

    it("deletes: its auth keys stop, its sessions end with a row each, and it is gone from every read", async () => {
      const id = await makeIdentity();
      const key = await makeAuthKey(id);
      const session = await seedSession(id, key.id);
      const bystander = await makeIdentity("bystander");
      const bystanderKey = await makeAuthKey(bystander);
      const kept = await seedSession(bystander, bystanderKey.id);

      expect((await call(as(MEMBER), "DELETE", `/machines/${id}`)).status).toBe(
        403,
      );
      expect(
        (await call(as(MANAGER), "DELETE", `/machines/${id}`)).status,
      ).toBe(204);

      expect((await call(bearer(key.token), "GET", "/identity")).status).toBe(
        401,
      );
      expect(await endedAt(session)).toBeInstanceOf(Date);
      expect(await endedAt(kept)).toBeNull();
      expect(
        (await call(bearer(bystanderKey.token), "GET", "/identity")).status,
      ).toBe(200);
      expect((await call(as(OWNER), "GET", `/machines/${id}`)).status).toBe(
        404,
      );
      expect((await call(as(OWNER), "DELETE", `/machines/${id}`)).status).toBe(
        404,
      );
      const list = await call(as(OWNER), "GET", `/vaults/${VAULT}/machines`);
      expect(dataOf(list).map((row) => row.id)).toEqual([bystander]);
      // The row stays, marked, so its sessions can still name it.
      expect(
        (await db.identity.findUniqueOrThrow({ where: { id } })).deletedAt,
      ).toBeInstanceOf(Date);
      expect(
        (await db.identityAuthKey.findUniqueOrThrow({ where: { id: key.id } }))
          .revokedAt,
      ).toBeInstanceOf(Date);

      const [deleted] = (await auditRows("identity")).filter(
        (row) => row.action === "delete",
      );
      expect(deleted).toMatchObject({
        workspaceId: VAULT,
        userId: MANAGER,
        metadata: { identityId: id, revokedAuthKeys: 1, endedSessions: 1 },
      });
      const ended = (await auditRows("agent-session")).filter(
        (row) => row.action === "delete",
      );
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({
        actorKind: "system",
        userId: null,
        workspaceId: VAULT,
        metadata: {
          sessionId: session,
          reason: "identity_deleted",
          identityId: id,
        },
      });
    });
  });

  describe("auth keys", () => {
    it("makes one, shown once, with no end", async () => {
      const id = await makeIdentity();
      const made = await call(
        as(MANAGER),
        "POST",
        `/machines/${id}/auth-keys`,
        { name: "nightly" },
      );
      expect(made.status).toBe(201);
      expect(Object.keys(made.json).sort()).toEqual([
        "createdAt",
        "expiresAt",
        "id",
        "key",
        "lastUsedAt",
        "name",
      ]);
      expect(String(made.json.key)).toMatch(
        /^oc_auth_[A-Za-z0-9]{12}_[A-Za-z0-9_-]{43}$/,
      );
      // It stops by itself after 90 days unused (lib/auth-key-life.ts).
      expect(made.json.expiresAt).toBeNull();
      await expect(
        db.identityAuthKey.findUniqueOrThrow({
          where: { id: String(made.json.id) },
          select: { expiresAt: true },
        }),
      ).resolves.toEqual({ expiresAt: null });

      // Never the key again, and never its hash: not in a read, not in the
      // audit log.
      const token = String(made.json.key);
      const list = await call(as(MEMBER), "GET", `/machines/${id}/auth-keys`);
      expect(list.status).toBe(200);
      const rows = await auditRows("auth-key");
      const row = await db.identityAuthKey.findUniqueOrThrow({
        where: { id: String(made.json.id) },
      });
      for (const text of [JSON.stringify(list.json), JSON.stringify(rows)]) {
        expect(text).not.toContain(token);
        expect(text).not.toContain(token.split("_")[3]);
        expect(text).not.toContain(row.secretHash);
      }
      expect(rows[0]).toMatchObject({
        action: "create",
        workspaceId: VAULT,
        userId: MANAGER,
        metadata: { authKeyId: made.json.id, identityId: id, name: "nightly" },
      });
      const identity = await call(as(OWNER), "GET", `/machines/${id}`);
      expect(identity.json.authKeyCount).toBe(1);
    });

    it("takes no end: a body that names one is refused", async () => {
      const id = await makeIdentity();
      for (const expiresInDays of [null, 1, 90, 365]) {
        const res = await call(as(OWNER), "POST", `/machines/${id}/auth-keys`, {
          name: "x",
          expiresInDays,
        });
        expect([expiresInDays, res.status]).toEqual([expiresInDays, 422]);
      }
      expect(
        await db.identityAuthKey.count({ where: { identityId: id } }),
      ).toBe(0);
    });

    it("refuses an Idempotency-Key, so no copy of the key is stored", async () => {
      const id = await makeIdentity();
      const res = await call(
        { ...as(OWNER), "idempotency-key": "never-stored-1" },
        "POST",
        `/machines/${id}/auth-keys`,
        { name: "x" },
      );
      expect(res.status).toBe(400);
      expect(
        await db.identityAuthKey.count({ where: { identityId: id } }),
      ).toBe(0);
      expect(
        await db.idempotencyKey.count({ where: { organizationId: ORG } }),
      ).toBe(0);
    });

    it("is made by who manages the vault only, and several may be live at once", async () => {
      const id = await makeIdentity();
      expect(
        (
          await call(as(MEMBER), "POST", `/machines/${id}/auth-keys`, {
            name: "x",
          })
        ).status,
      ).toBe(403);
      const one = await makeAuthKey(id, "one");
      const two = await makeAuthKey(id, "two");
      for (const { token } of [one, two]) {
        expect((await call(bearer(token), "GET", "/identity")).status).toBe(
          200,
        );
      }
      const taken = await call(as(OWNER), "POST", `/machines/${id}/auth-keys`, {
        name: "one",
      });
      expect([taken.status, issueOf(taken)]).toEqual([409, "name_taken"]);
    });

    it("lists the live and the run out, newest first, and never a revoked one", async () => {
      const id = await makeIdentity();
      const live = await makeAuthKey(id, "live");
      const ranOut = await makeAuthKey(id, "ran-out");
      const revoked = await makeAuthKey(id, "revoked");
      await db.identityAuthKey.update({
        where: { id: ranOut.id },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      expect(
        (
          await call(
            as(OWNER),
            "DELETE",
            `/machines/${id}/auth-keys/${revoked.id}`,
          )
        ).status,
      ).toBe(204);

      const list = await call(as(MEMBER), "GET", `/machines/${id}/auth-keys`);
      expect(dataOf(list).map((row) => row.name)).toEqual(["ran-out", "live"]);
      // The count is of keys that work: not the one that ran out.
      const identity = await call(as(OWNER), "GET", `/machines/${id}`);
      expect(identity.json.authKeyCount).toBe(1);
      expect(
        (await call(bearer(ranOut.token), "GET", "/identity")).status,
      ).toBe(401);
      expect((await call(bearer(live.token), "GET", "/identity")).status).toBe(
        200,
      );
      // A revoked key's name is free.
      await makeAuthKey(id, "revoked");
    });

    it("refuses one machine's cursor on another machine's keys", async () => {
      const id = await makeIdentity("one");
      const other = await makeIdentity("two");
      for (const name of ["a", "b", "c"]) await makeAuthKey(id, name);
      for (const name of ["d", "e", "f"]) await makeAuthKey(other, name);
      const first = await call(
        as(OWNER),
        "GET",
        `/machines/${id}/auth-keys?limit=2`,
      );
      const cursor = encodeURIComponent(String(first.json.nextCursor));
      const elsewhere = await call(
        as(OWNER),
        "GET",
        `/machines/${other}/auth-keys?limit=2&cursor=${cursor}`,
      );
      expect([elsewhere.status, elsewhere.json.error]).toMatchObject([
        400,
        { code: "bad_request" },
      ]);
    });

    it("revoke stops the key at once and leaves its sessions, unless asked to end them", async () => {
      const id = await makeIdentity();
      const quiet = await makeAuthKey(id, "quiet");
      const loud = await makeAuthKey(id, "loud");
      const ofQuiet = await seedSession(id, quiet.id);
      const ofLoud = await seedSession(id, loud.id);
      const path = `/machines/${id}/auth-keys`;

      expect(
        (await call(as(MEMBER), "DELETE", `${path}/${quiet.id}`)).status,
      ).toBe(403);
      expect(
        (await call(as(MANAGER), "DELETE", `${path}/${quiet.id}`)).status,
      ).toBe(204);
      expect((await call(bearer(quiet.token), "GET", "/identity")).status).toBe(
        401,
      );
      expect(await endedAt(ofQuiet)).toBeNull();
      // Again: it is not there any more.
      expect(
        (await call(as(MANAGER), "DELETE", `${path}/${quiet.id}`)).status,
      ).toBe(404);

      expect(
        (
          await call(
            as(MANAGER),
            "DELETE",
            `${path}/${loud.id}?endSessions=true`,
          )
        ).status,
      ).toBe(204);
      expect(await endedAt(ofLoud)).toBeInstanceOf(Date);
      expect(await endedAt(ofQuiet)).toBeNull();
      const ended = (await auditRows("agent-session")).map(
        (row) => row.metadata,
      );
      expect(ended).toEqual([
        expect.objectContaining({
          sessionId: ofLoud,
          reason: "auth_key_revoked",
          authKeyId: loud.id,
          identityId: id,
        }),
      ]);
      const revokes = (await auditRows("auth-key"))
        .filter((row) => row.action === "delete")
        .map(
          (row) => (row.metadata as { endedSessions: number }).endedSessions,
        );
      expect(revokes).toEqual([0, 1]);
    });

    it("is revoked only through its own identity", async () => {
      const mine = await makeIdentity("mine");
      const other = await makeIdentity("other");
      const key = await makeAuthKey(other);
      const theirs = await db.identityAuthKey.findFirstOrThrow({
        where: { identityId: OTHER_DEVICE },
      });
      for (const keyId of [key.id, theirs.id, "no-such-key"]) {
        const res = await call(
          as(OWNER),
          "DELETE",
          `/machines/${mine}/auth-keys/${keyId}`,
        );
        expect(res.status).toBe(404);
      }
      expect((await call(bearer(key.token), "GET", "/identity")).status).toBe(
        200,
      );
      expect(
        (
          await db.identityAuthKey.findUniqueOrThrow({
            where: { id: theirs.id },
          })
        ).revokedAt,
      ).toBeNull();
    });
  });

  describe("devices are not machines", () => {
    it("a device's id is not found on every machine route, for its person and for an admin", async () => {
      const laptop = await seedDevice(MEMBER);
      const machine = await makeIdentity();
      const machineKey = await makeAuthKey(machine);
      for (const who of [MEMBER, OWNER]) {
        const path = `/machines/${laptop.id}`;
        const answers = [
          await call(as(who), "GET", path),
          await call(as(who), "PATCH", path, { paused: true }),
          await call(as(who), "DELETE", path),
          await call(as(who), "GET", `${path}/auth-keys`),
          await call(as(who), "POST", `${path}/auth-keys`, { name: "x" }),
          await call(
            as(who),
            "DELETE",
            `${path}/auth-keys/${laptop.authKeyId}`,
          ),
          // Nor is a machine's key revoked through a device.
          await call(as(who), "DELETE", `${path}/auth-keys/${machineKey.id}`),
        ];
        expect([who, ...answers.map((answer) => answer.status)]).toEqual([
          who,
          ...answers.map(() => 404),
        ]);
      }
      // The device, its key and the machine's key are as they were.
      expect(
        await db.identity.findUniqueOrThrow({ where: { id: laptop.id } }),
      ).toMatchObject({ disabledAt: null, deletedAt: null });
      expect(
        await db.identityAuthKey.count({
          where: { identityId: laptop.id, revokedAt: null },
        }),
      ).toBe(1);
      expect(
        (await call(bearer(laptop.token), "GET", "/identity")).status,
      ).toBe(200);
      expect(
        (await call(bearer(machineKey.token), "GET", "/identity")).status,
      ).toBe(200);
    });

    it("a vault's list holds its machines and no device, and the computers list is gone", async () => {
      await seedDevice(MEMBER);
      await seedDevice(MANAGER);
      const machine = await makeIdentity();
      const list = await call(as(OWNER), "GET", `/vaults/${VAULT}/machines`);
      expect(dataOf(list).map((row) => row.id)).toEqual([machine]);
      expect(
        Object.keys((list.json.data as Record<string, unknown>[])[0] ?? {}),
      ).not.toContain("kind");
      expect((await call(as(MEMBER), "GET", "/computers")).status).toBe(404);
    });
  });

  describe("an identity's own calls", () => {
    it("a machine reads itself, its organization and the key that called, and nobody", async () => {
      const id = await makeIdentity("ci-runner");
      await makeAuthKey(id, "other");
      const { id: keyId, token } = await makeAuthKey(id, "calling");
      const own = await call(bearer(token), "GET", "/identity");
      expect(own.status).toBe(200);
      expect(own.json).toEqual({
        identity: { id, kind: "machine", name: "ci-runner", vaultId: VAULT },
        organization: { id: ORG, name: ORG, slug: `${ORG}-slug` },
        // A machine's key has no end: it stops after 90 days unused.
        key: { id: keyId, name: "calling", expiresAt: null },
      });
      expect(JSON.stringify(own.json)).not.toContain("@example.com");
    });

    it("a device reads itself with its key, with no vault and no person", async () => {
      const laptop = await seedDevice(MEMBER);
      const own = await call(bearer(laptop.token), "GET", "/identity");
      expect(own.status).toBe(200);
      expect(own.json).toEqual({
        identity: {
          id: laptop.id,
          kind: "device",
          name: "laptop",
          vaultId: null,
        },
        organization: { id: ORG, name: ORG, slug: `${ORG}-slug` },
        key: {
          id: laptop.authKeyId,
          name: "onecli login",
          expiresAt: expect.any(String),
        },
      });
      expect(JSON.stringify(own.json)).not.toContain("@example.com");
    });

    it("is refused on the routes for a person, with one answer", async () => {
      const id = await makeIdentity();
      const { id: keyId, token } = await makeAuthKey(id);
      for (const [method, path, body] of [
        ["GET", "/me", undefined],
        ["GET", "/keys", undefined],
        ["GET", "/me/devices", undefined],
        ["DELETE", "/me/devices", undefined],
        ["GET", `/machines/${id}`, undefined],
        ["PATCH", `/machines/${id}`, { paused: false }],
        ["DELETE", `/machines/${id}`, undefined],
        ["GET", `/vaults/${VAULT}/machines`, undefined],
        ["POST", `/vaults/${VAULT}/machines`, { name: "more" }],
        ["GET", `/machines/${id}/auth-keys`, undefined],
        ["POST", `/machines/${id}/auth-keys`, { name: "more" }],
        ["DELETE", `/machines/${id}/auth-keys/${keyId}`, undefined],
      ] as const) {
        const res = await call(bearer(token), method, path, body);
        expect([method, path, res.status, issueOf(res)]).toEqual([
          method,
          path,
          403,
          "identity_not_allowed",
        ]);
      }
      expect(await db.identity.count({ where: { vaultId: VAULT } })).toBe(1);
      expect(
        await db.identityAuthKey.count({ where: { identityId: id } }),
      ).toBe(1);
      // Refused everywhere, so never shown as used. A call it may make is.
      const lastUsed = () =>
        Promise.all([
          db.identity.findUniqueOrThrow({
            where: { id },
            select: { lastUsedAt: true },
          }),
          db.identityAuthKey.findUniqueOrThrow({
            where: { id: keyId },
            select: { lastUsedAt: true },
          }),
        ]);
      expect(await lastUsed()).toEqual([
        { lastUsedAt: null },
        { lastUsedAt: null },
      ]);
      expect((await call(bearer(token), "GET", "/identity")).status).toBe(200);
      await vi.waitFor(async () => {
        const rows = await lastUsed();
        expect(rows.every((row) => row.lastUsedAt !== null)).toBe(true);
      });
      // And a person or an API key is not an identity.
      expect((await call(as(OWNER), "GET", "/identity")).status).toBe(401);
    });

    it("a key with no end works while used, and stops after 90 days unused", async () => {
      const id = await makeIdentity();
      const used = await makeAuthKey(id, "used");
      const idle = await makeAuthKey(id, "idle");
      const never = await makeAuthKey(id, "never used");
      const ago = (days: number) => new Date(Date.now() - days * DAY);
      const idleSince = ago(91);
      const dated = (
        keyId: string,
        data: { createdAt?: Date; lastUsedAt?: Date | null; expiresAt?: Date },
      ) => db.identityAuthKey.update({ where: { id: keyId }, data });
      await dated(used.id, { createdAt: ago(400), lastUsedAt: ago(89) });
      await dated(idle.id, { createdAt: ago(400), lastUsedAt: idleSince });
      await dated(never.id, { createdAt: ago(91), lastUsedAt: null });
      const status = async (token: string) =>
        (await call(bearer(token), "GET", "/identity")).status;
      expect(await status(used.token)).toBe(200);
      expect(await status(idle.token)).toBe(401);
      expect(await status(never.token)).toBe(401);
      // A refused try never brings an idle key back.
      await expect(
        db.identityAuthKey.findUniqueOrThrow({
          where: { id: idle.id },
          select: { lastUsedAt: true },
        }),
      ).resolves.toEqual({ lastUsedAt: idleSince });
      // A key made before keeps its end, and stops at it.
      await dated(used.id, { expiresAt: ago(1) });
      expect(await status(used.token)).toBe(401);
    });

    it("a machine's auth key cannot sign out as a device, and the old self-revoke is gone", async () => {
      const id = await makeIdentity();
      const { token } = await makeAuthKey(id);
      const signOut = await call(bearer(token), "DELETE", "/me/device");
      expect(signOut.status).toBe(403);
      expect((signOut.json.error as { code: string }).code).toBe("forbidden");
      expect(
        (await call(bearer(token), "DELETE", "/identity/auth-key")).status,
      ).toBe(404);
      expect((await call(bearer(token), "GET", "/identity")).status).toBe(200);
      expect(
        await db.identity.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({ deletedAt: null });
    });
  });

  describe("the API key that made auth keys", () => {
    const apiKey = async (name: string) => {
      const made = await call(as(OWNER), "POST", "/keys", {
        name,
        permissions: ["manage"],
      });
      expect(made.status).toBe(201);
      return { id: String(made.json.id), token: String(made.json.key) };
    };
    const authKeyBy = async (token: string, identityId: string, name: string) =>
      String(
        (
          await call(
            bearer(token),
            "POST",
            `/machines/${identityId}/auth-keys`,
            {
              name,
            },
          )
        ).json.key,
      );

    it("counts the live ones it made, and leaves them working when it is revoked", async () => {
      const id = await makeIdentity();
      const key = await apiKey("terraform");
      const made = await authKeyBy(key.token, id, "by-terraform");
      await makeAuthKey(id, "by-hand");

      const read = await call(as(OWNER), "GET", `/keys/${key.id}`);
      expect(read.json.authKeyCount).toBe(1);
      const list = await call(as(OWNER), "GET", "/keys");
      expect(
        (list.json.data as { name: string; authKeyCount: number }[]).map(
          (row) => [row.name, row.authKeyCount],
        ),
      ).toEqual([["terraform", 1]]);

      expect((await call(as(OWNER), "DELETE", `/keys/${key.id}`)).status).toBe(
        204,
      );
      expect((await call(bearer(made), "GET", "/identity")).status).toBe(200);
    });

    it("with revokeAuthKeys=true takes the ones it made with it, and no other", async () => {
      const id = await makeIdentity();
      const key = await apiKey("terraform");
      const other = await apiKey("other");
      const made = await authKeyBy(key.token, id, "by-terraform");
      const byOther = await authKeyBy(other.token, id, "by-other");
      const byHand = await makeAuthKey(id, "by-hand");
      const session = await seedSession(id, byHand.id);

      expect(
        (await call(as(OWNER), "DELETE", `/keys/${key.id}?revokeAuthKeys=true`))
          .status,
      ).toBe(204);
      expect((await call(bearer(made), "GET", "/identity")).status).toBe(401);
      for (const token of [byOther, byHand.token]) {
        expect((await call(bearer(token), "GET", "/identity")).status).toBe(
          200,
        );
      }
      expect(await endedAt(session)).toBeNull();
      const [row] = (await auditRows("api-key")).filter(
        (r) => r.action === "delete",
      );
      expect(row?.metadata).toMatchObject({
        keyId: key.id,
        revokedAuthKeys: 1,
      });
    });
  });

  describe("a key made for one vault", () => {
    // An older `oc_` key reaches one vault and nothing outside it, whoever
    // its person is. Here its person is the organization's owner.
    const pinnedKey = async () => {
      const key = oldKeyToken("a7");
      await seedOldKey({
        key,
        userId: OWNER,
        organizationId: ORG,
        workspaceId: VAULT,
      });
      return bearer(key);
    };

    it("reads the machines of its vault only, and no device, its person's included", async () => {
      const mine = await makeIdentity("mine");
      const elsewhere = await makeIdentity("two", VAULT_2);
      const own = await seedDevice(OWNER, "owners");
      const key = await pinnedKey();

      expect((await call(key, "GET", `/machines/${mine}`)).status).toBe(200);
      expect(
        dataOf(await call(key, "GET", `/vaults/${VAULT}/machines`)).map(
          (row) => row.id,
        ),
      ).toEqual([mine]);
      for (const id of [elsewhere, own.id]) {
        expect([
          id,
          (await call(key, "GET", `/machines/${id}`)).status,
        ]).toEqual([id, 404]);
      }
      // Control: the same person signed in reads the other vault's machine.
      expect(
        (await call(as(OWNER), "GET", `/machines/${elsewhere}`)).status,
      ).toBe(200);
    });
  });

  describe("a write and its audit row are one transaction", () => {
    const refusingAuditRows = <T>(work: () => Promise<T>) =>
      whileRefusingAuditRows(
        db,
        "identities_refuse_audit",
        `NEW.organization_id = '${ORG}'`,
        work,
      );

    it("with no row written, no identity is made, changed or deleted", async () => {
      const id = await makeIdentity("kept");
      const before = await db.identity.findUniqueOrThrow({ where: { id } });
      const answers = await refusingAuditRows(async () => [
        await call(as(OWNER), "POST", `/vaults/${VAULT}/machines`, {
          name: "never",
        }),
        await call(as(OWNER), "PATCH", `/machines/${id}`, {
          name: "renamed",
          paused: true,
        }),
        await call(as(OWNER), "DELETE", `/machines/${id}`),
      ]);
      expect(answers.map((answer) => answer.status)).toEqual([500, 500, 500]);
      expect(await db.identity.findMany({ where: { vaultId: VAULT } })).toEqual(
        [before],
      );
    });

    it("with no row written, no auth key is made or revoked", async () => {
      const id = await makeIdentity();
      const key = await makeAuthKey(id);
      const session = await seedSession(id, key.id);
      const path = `/machines/${id}/auth-keys`;
      const answers = await refusingAuditRows(async () => [
        await call(as(OWNER), "POST", path, { name: "never" }),
        await call(as(OWNER), "DELETE", `${path}/${key.id}?endSessions=true`),
      ]);
      expect(answers.map((answer) => answer.status)).toEqual([500, 500]);
      expect(
        await db.identityAuthKey.findMany({
          where: { organizationId: ORG },
          select: { id: true, revokedAt: true },
          orderBy: { createdAt: "asc" },
        }),
      ).toEqual([{ id: key.id, revokedAt: null }]);
      expect(await endedAt(session)).toBeNull();
      // The key still works.
      expect((await call(bearer(key.token), "GET", "/identity")).status).toBe(
        200,
      );
    });
  });

  // The page where an AWS key's permissions are set names its IAM user. The
  // person who would change it there reads that, and a machine does not.
  it("reads its vault's services without whose key each one is", async () => {
    const SERVICE = `${P}aws`;
    await db.appConnection.create({
      data: {
        id: SERVICE,
        provider: "aws",
        label: "Production",
        credentials: "stored-value-7c2d",
        metadata: { keyId: "AKIA...MPLE", iamUser: "dana" },
        scope: "workspace",
        workspaceId: VAULT,
        organizationId: ORG,
      },
    });
    const path = `/vaults/${VAULT}/services`;
    const key = await makeAuthKey(await makeIdentity());
    const read = await call(bearer(key.token), "GET", path);
    expect(read.status).toBe(200);
    expect(read.json.data).toMatchObject([
      { id: SERVICE, name: "Production", keyPermissions: null },
    ]);
    expect(JSON.stringify(read.json)).not.toContain("dana");
    // Control: a person reads the page.
    const person = await call(as(MEMBER), "GET", path);
    expect(person.json.data).toMatchObject([
      {
        id: SERVICE,
        keyPermissions: {
          page: expect.stringContaining("/users/details/dana"),
        },
      },
    ]);
  });

  describe("a start that crosses a write on its identity", () => {
    const SERVICE = `${P}service`;

    /**
     * Holds `write` open in its transaction, starts a session with the
     * auth key, sees the start wait on the row `waitsOn` names, then lets
     * the write commit. Checked, not timed: with the start's row lock
     * gone, no backend ever waits and this fails by name.
     */
    const startDuring = async (
      token: string,
      waitsOn: "identities" | "identity_auth_keys",
      write: (
        tx: Parameters<Parameters<Db["$transaction"]>[0]>[0],
      ) => Promise<unknown>,
    ): Promise<Answer> => {
      await db.secret.create({
        data: {
          id: SERVICE,
          name: SERVICE,
          type: "generic",
          encryptedValue: "stored-value-4e1a",
          hostPattern: "service.example.com",
          scope: "workspace",
          workspaceId: VAULT,
          organizationId: ORG,
        },
      });
      const holding = deferred();
      const hold = deferred();
      const writer = db.$transaction(
        async (tx) => {
          await write(tx);
          holding.release();
          await hold.promise;
        },
        { timeout: 15_000 },
      );
      await holding.promise;
      const started = call(bearer(token), "POST", "/agent-sessions", {
        services: [SERVICE],
        name: "crossing",
      });
      const settled = started.then(
        () => undefined,
        () => undefined,
      );
      try {
        await waitForLockWaiters(db, {
          queryLike: `%FROM ${waitsOn}%FOR SHARE%`,
          timeoutMs: 3_000,
        });
      } finally {
        hold.release();
        await writer;
        await settled;
      }
      return started;
    };

    const liveSessions = () =>
      db.agentSession.count({
        where: { organizationId: ORG, endedAt: null },
      });

    it("control: with nothing crossing it, the start works", async () => {
      const id = await makeIdentity();
      const key = await makeAuthKey(id);
      await db.secret.create({
        data: {
          id: SERVICE,
          name: SERVICE,
          type: "generic",
          encryptedValue: "stored-value-4e1a",
          hostPattern: "service.example.com",
          scope: "workspace",
          workspaceId: VAULT,
          organizationId: ORG,
        },
      });
      const started = await call(bearer(key.token), "POST", "/agent-sessions", {
        services: [SERVICE],
        name: "alone",
      });
      expect(started.status).toBe(201);
      expect(await liveSessions()).toBe(1);
    });

    it("a delete: the start waits for it, then starts nothing", async () => {
      const id = await makeIdentity();
      const key = await makeAuthKey(id);
      const started = await startDuring(key.token, "identities", (tx) =>
        identities.deleteMachineInTx(
          tx,
          { id, organizationId: ORG },
          new Date(),
        ),
      );
      // Its key is dead now: the same 401 as an unknown key.
      expect(started.status).toBe(401);
      expect(await liveSessions()).toBe(0);
    });

    it("a pause: the start waits for it, then starts nothing", async () => {
      const id = await makeIdentity();
      const key = await makeAuthKey(id);
      const started = await startDuring(key.token, "identities", (tx) =>
        identities.changeMachineInTx(
          tx,
          { id, organizationId: ORG },
          { paused: true },
          new Date(),
        ),
      );
      expect(started.status).toBe(403);
      expect(await liveSessions()).toBe(0);
    });

    it("a revoke that ends the key's sessions: the start waits for it, then starts nothing", async () => {
      const id = await makeIdentity();
      const key = await makeAuthKey(id);
      const earlier = await seedSession(id, key.id);
      const started = await startDuring(key.token, "identity_auth_keys", (tx) =>
        authKeys.revokeAuthKeyInTx(
          tx,
          { id, organizationId: ORG },
          key.id,
          { endSessions: true },
          new Date(),
        ),
      );
      // The key is revoked now: the same 401 as an unknown key.
      expect(started.status).toBe(401);
      expect(await endedAt(earlier)).toBeInstanceOf(Date);
      expect(await liveSessions()).toBe(0);
    });
  });
});
