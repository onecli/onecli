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
 * `/v2` identities and auth keys on a real PostgreSQL, through the app:
 * who may read and change each kind, what an auth key is and when it
 * stops, what a delete takes with it, and that no route makes a computer.
 *
 * Another organization holds a vault, an identity and a computer in every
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
const OTHER_COMPUTER = `${P}other-computer`;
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
  const made = await call(as(OWNER), "POST", `/vaults/${vaultId}/identities`, {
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
    `/identities/${identityId}/auth-keys`,
    { name },
  );
  expect(made.status).toBe(201);
  return { id: String(made.json.id), token: String(made.json.key) };
};

/** A computer, as the sign-in makes one: no route does. */
const seedComputer = async (
  userId: string,
  name = "laptop",
  organizationId = ORG,
  id?: string,
) => {
  const identity = await db.identity.create({
    data: {
      ...(id ? { id } : {}),
      organizationId,
      userId,
      name,
      createdByUserId: userId,
    },
    select: { id: true, organizationId: true },
  });
  const { key, token } = await db.$transaction((tx) =>
    authKeys.createAuthKeyInTx(tx, {
      identity,
      name: "onecli login",
      expiresAt: new Date(Date.now() + 90 * DAY),
      createdByUserId: userId,
      createdByKeyId: null,
    }),
  );
  return { id: identity.id, authKeyId: key.id, token };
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
  await db.identity.deleteMany({ where: { organizationId: orgs } });
  await db.managingKey.deleteMany({ where: { organizationId: orgs } });
  await db.workspace.deleteMany({ where: { organizationId: orgs } });
  await db.accessProfile.deleteMany({ where: { organizationId: orgs } });
  await db.organizationMember.deleteMany({ where: { organizationId: orgs } });
  await db.organization.deleteMany({ where: { id: orgs } });
  await db.user.deleteMany({ where: { id: { in: USERS } } });
};

describe.skipIf(!PROOF_URL)("identity routes (real PostgreSQL)", () => {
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
    await seedComputer(OTHER_USER, "their-laptop", OTHER_ORG, OTHER_COMPUTER);
  });

  describe("making a vault's identity", () => {
    it("answers the identity, with who made it and that the maker may change it", async () => {
      const made = await call(
        as(MANAGER),
        "POST",
        `/vaults/${VAULT}/identities`,
        { name: "  ci-runner ", description: "Runs the nightly job" },
      );
      expect(made.status).toBe(201);
      expect(made.json).toMatchObject({
        kind: "vault",
        name: "ci-runner",
        description: "Runs the nightly job",
        vaultId: VAULT,
        owner: null,
        paused: false,
        lastUsedAt: null,
        authKeyCount: 0,
        liveSessionCount: 0,
        createdBy: { person: `${MANAGER}@example.com`, keyName: null },
        canChange: true,
      });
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
      const path = `/vaults/${VAULT}/identities`;
      expect((await call(as(MEMBER), "POST", path, body)).status).toBe(403);
      expect((await call(as(OUTSIDER), "POST", path, body)).status).toBe(403);
      expect(
        (
          await call(
            as(OWNER),
            "POST",
            `/vaults/${OTHER_VAULT}/identities`,
            body,
          )
        ).status,
      ).toBe(404);
      expect(await db.identity.count({ where: { organizationId: ORG } })).toBe(
        0,
      );
      expect(await db.identity.count({ where: { vaultId: OTHER_VAULT } })).toBe(
        1,
      );
    });

    it("refuses a field it does not know, so nobody believes a computer was made", async () => {
      for (const extra of [
        { kind: "computer" },
        { userId: MEMBER },
        { vaultId: VAULT_2 },
      ]) {
        const res = await call(
          as(OWNER),
          "POST",
          `/vaults/${VAULT}/identities`,
          { name: "x", ...extra },
        );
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
      const path = `/vaults/${VAULT}/identities`;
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
      const again = await call(
        as(OWNER),
        "POST",
        `/vaults/${VAULT}/identities`,
        { name: "deploy" },
      );
      expect([again.status, issueOf(again)]).toEqual([409, "name_taken"]);
      // Another vault may hold the same name.
      await makeIdentity("deploy", VAULT_2);
      expect(
        (await call(as(OWNER), "DELETE", `/identities/${first}`)).status,
      ).toBe(204);
      await makeIdentity("deploy");
    });

    it("takes an Idempotency-Key: the same call again answers the first identity", async () => {
      const headers = { ...as(OWNER), "idempotency-key": "make-once-1" };
      const path = `/vaults/${VAULT}/identities`;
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
      const path = `/vaults/${VAULT}/identities`;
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
        const list = await call(as(who), "GET", `/vaults/${VAULT}/identities`);
        expect(list.status).toBe(200);
        expect(dataOf(list).map((row) => row.id)).toEqual([second, first]);
        expect(dataOf(list).map((row) => row.canChange)).toEqual([
          canChange,
          canChange,
        ]);
        const one = await call(as(who), "GET", `/identities/${first}`);
        expect([one.status, one.json.canChange]).toEqual([200, canChange]);
      }
    });

    it("pages the list", async () => {
      const ids = [];
      for (const name of ["a", "b", "c"]) ids.push(await makeIdentity(name));
      const path = `/vaults/${VAULT}/identities?limit=2`;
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

    it("answers 404 for an identity the caller cannot reach, as for one that does not exist", async () => {
      const mine = await makeIdentity();
      const onVault2 = await makeIdentity("two", VAULT_2);
      const answers = [
        await call(as(OUTSIDER), "GET", `/identities/${mine}`),
        await call(as(MEMBER), "GET", `/identities/${onVault2}`),
        await call(as(OWNER), "GET", `/identities/${OTHER_IDENTITY}`),
        await call(as(OWNER), "GET", `/identities/${OTHER_COMPUTER}`),
        await call(as(OWNER), "GET", "/identities/no-such-identity"),
        await call(as(OUTSIDER), "GET", `/identities/${mine}/auth-keys`),
        await call(as(OWNER), "PATCH", `/identities/${OTHER_IDENTITY}`, {
          paused: true,
        }),
        await call(as(OWNER), "DELETE", `/identities/${OTHER_IDENTITY}`),
        await call(
          as(OWNER),
          "POST",
          `/identities/${OTHER_IDENTITY}/auth-keys`,
          {
            name: "x",
          },
        ),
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
        (await call(as(OWNER), "GET", `/vaults/${OTHER_VAULT}/identities`))
          .status,
      ).toBe(404);
      expect(
        (await call(as(OUTSIDER), "GET", `/vaults/${VAULT}/identities`)).status,
      ).toBe(403);
    });
  });

  describe("changing", () => {
    it("renames and describes, for who manages the vault only", async () => {
      const id = await makeIdentity("old");
      expect(
        (await call(as(MEMBER), "PATCH", `/identities/${id}`, { name: "x" }))
          .status,
      ).toBe(403);
      const changed = await call(as(MANAGER), "PATCH", `/identities/${id}`, {
        name: "new",
        description: "now described",
      });
      expect(changed.status).toBe(200);
      expect(changed.json).toMatchObject({
        id,
        name: "new",
        description: "now described",
      });
      const cleared = await call(as(MANAGER), "PATCH", `/identities/${id}`, {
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
      const changed = await call(as(MANAGER), "PATCH", `/identities/${id}`, {});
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
        kind: "vault",
        viaKeyId: null,
      });
    });

    it("refuses a rename onto a live name of the same vault, and an unknown field", async () => {
      const id = await makeIdentity("one");
      await makeIdentity("two");
      const taken = await call(as(OWNER), "PATCH", `/identities/${id}`, {
        name: "two",
      });
      expect([taken.status, issueOf(taken)]).toEqual([409, "name_taken"]);
      expect(
        (
          await call(as(OWNER), "PATCH", `/identities/${id}`, {
            vaultId: VAULT_2,
          })
        ).status,
      ).toBe(422);
    });

    it("pauses: its auth keys are told so, and work again when it is turned on", async () => {
      const id = await makeIdentity();
      const { token } = await makeAuthKey(id);
      expect((await call(bearer(token), "GET", "/identity")).status).toBe(200);

      const paused = await call(as(OWNER), "PATCH", `/identities/${id}`, {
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
      await call(as(OWNER), "PATCH", `/identities/${id}`, { paused: true });
      expect(
        (await db.identity.findUniqueOrThrow({ where: { id } })).disabledAt,
      ).toEqual(at);

      const on = await call(as(OWNER), "PATCH", `/identities/${id}`, {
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

      expect(
        (await call(as(MEMBER), "DELETE", `/identities/${id}`)).status,
      ).toBe(403);
      expect(
        (await call(as(MANAGER), "DELETE", `/identities/${id}`)).status,
      ).toBe(204);

      expect((await call(bearer(key.token), "GET", "/identity")).status).toBe(
        401,
      );
      expect(await endedAt(session)).toBeInstanceOf(Date);
      expect(await endedAt(kept)).toBeNull();
      expect(
        (await call(bearer(bystanderKey.token), "GET", "/identity")).status,
      ).toBe(200);
      expect((await call(as(OWNER), "GET", `/identities/${id}`)).status).toBe(
        404,
      );
      expect(
        (await call(as(OWNER), "DELETE", `/identities/${id}`)).status,
      ).toBe(404);
      const list = await call(as(OWNER), "GET", `/vaults/${VAULT}/identities`);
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
    it("makes one, shown once, that ends in 90 days unless told", async () => {
      const id = await makeIdentity();
      const before = Date.now();
      const made = await call(
        as(MANAGER),
        "POST",
        `/identities/${id}/auth-keys`,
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
      const end = new Date(String(made.json.expiresAt)).getTime();
      expect(end).toBeGreaterThanOrEqual(before + 90 * DAY);
      expect(end).toBeLessThanOrEqual(Date.now() + 90 * DAY);

      const short = await call(
        as(MANAGER),
        "POST",
        `/identities/${id}/auth-keys`,
        { name: "one-day", expiresInDays: 1 },
      );
      expect(
        new Date(String(short.json.expiresAt)).getTime(),
      ).toBeLessThanOrEqual(Date.now() + DAY);

      // Never the key again, and never its hash: not in a read, not in the
      // audit log.
      const token = String(made.json.key);
      const list = await call(as(MEMBER), "GET", `/identities/${id}/auth-keys`);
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
      const identity = await call(as(OWNER), "GET", `/identities/${id}`);
      expect(identity.json.authKeyCount).toBe(2);
    });

    it("always ends: no never, and 1 to 365 days", async () => {
      const id = await makeIdentity();
      for (const expiresInDays of [null, 0, 366, 1.5, "90"]) {
        const res = await call(
          as(OWNER),
          "POST",
          `/identities/${id}/auth-keys`,
          { name: "x", expiresInDays },
        );
        expect([expiresInDays, res.status]).toEqual([expiresInDays, 422]);
      }
      const longest = await call(
        as(OWNER),
        "POST",
        `/identities/${id}/auth-keys`,
        { name: "longest", expiresInDays: 365 },
      );
      expect(longest.status).toBe(201);
      expect(
        await db.identityAuthKey.count({ where: { identityId: id } }),
      ).toBe(1);
    });

    it("refuses an Idempotency-Key, so no copy of the key is stored", async () => {
      const id = await makeIdentity();
      const res = await call(
        { ...as(OWNER), "idempotency-key": "never-stored-1" },
        "POST",
        `/identities/${id}/auth-keys`,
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
          await call(as(MEMBER), "POST", `/identities/${id}/auth-keys`, {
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
      const taken = await call(
        as(OWNER),
        "POST",
        `/identities/${id}/auth-keys`,
        { name: "one" },
      );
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
            `/identities/${id}/auth-keys/${revoked.id}`,
          )
        ).status,
      ).toBe(204);

      const list = await call(as(MEMBER), "GET", `/identities/${id}/auth-keys`);
      expect(dataOf(list).map((row) => row.name)).toEqual(["ran-out", "live"]);
      // The count is of keys that work: not the one that ran out.
      const identity = await call(as(OWNER), "GET", `/identities/${id}`);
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

    it("revoke stops the key at once and leaves its sessions, unless asked to end them", async () => {
      const id = await makeIdentity();
      const quiet = await makeAuthKey(id, "quiet");
      const loud = await makeAuthKey(id, "loud");
      const ofQuiet = await seedSession(id, quiet.id);
      const ofLoud = await seedSession(id, loud.id);
      const path = `/identities/${id}/auth-keys`;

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
        where: { identityId: OTHER_COMPUTER },
      });
      for (const keyId of [key.id, theirs.id, "no-such-key"]) {
        const res = await call(
          as(OWNER),
          "DELETE",
          `/identities/${mine}/auth-keys/${keyId}`,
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

  describe("computers", () => {
    it("lists your own, in this organization only", async () => {
      const laptop = await seedComputer(MEMBER, "laptop");
      const desktop = await seedComputer(MEMBER, "desktop");
      await seedComputer(OUTSIDER, "not-yours");
      await makeIdentity("a-vault-identity");

      const list = await call(as(MEMBER), "GET", "/computers");
      expect(list.status).toBe(200);
      expect(dataOf(list).map((row) => row.id)).toEqual([
        desktop.id,
        laptop.id,
      ]);
      expect(list.json.data).toEqual([
        expect.objectContaining({
          kind: "computer",
          vaultId: null,
          owner: {
            id: MEMBER,
            name: "Mem Ber",
            email: `${MEMBER}@example.com`,
          },
          authKeyCount: 1,
          canChange: true,
        }),
        expect.objectContaining({ kind: "computer", canChange: true }),
      ]);
      expect(dataOf(await call(as(OWNER), "GET", "/computers"))).toEqual([]);
    });

    it("shows a vault the computers of the people who can use it, and lets its manager change none", async () => {
      const members = await seedComputer(MEMBER, "members");
      const owners = await seedComputer(OWNER, "owners");
      const outsiders = await seedComputer(OUTSIDER, "outsiders");
      const path = `/vaults/${VAULT}/identities?kind=computer`;

      const seenByManager = await call(as(MANAGER), "GET", path);
      expect(
        dataOf(seenByManager)
          .map((row) => [row.id, row.canChange])
          .sort(),
      ).toEqual(
        [
          [members.id, false],
          [owners.id, false],
        ].sort(),
      );
      // An admin may change every computer, and its person their own.
      const seenByOwner = await call(as(OWNER), "GET", path);
      expect(dataOf(seenByOwner).every((row) => row.canChange)).toBe(true);
      const seenByMember = await call(as(MEMBER), "GET", path);
      expect(
        dataOf(seenByMember)
          .map((row) => [row.id, row.canChange])
          .sort(),
      ).toEqual(
        [
          [members.id, true],
          [owners.id, false],
        ].sort(),
      );

      // By id: who shares a vault with its person reads it. Nobody else.
      expect(
        (await call(as(MANAGER), "GET", `/identities/${members.id}`)).status,
      ).toBe(200);
      expect(
        (await call(as(MANAGER), "GET", `/identities/${outsiders.id}`)).status,
      ).toBe(404);
      expect(
        (await call(as(OWNER), "GET", `/identities/${outsiders.id}`)).status,
      ).toBe(200);
      for (const [method, body] of [
        ["PATCH", { paused: true }],
        ["DELETE", undefined],
      ] as const) {
        expect(
          (await call(as(MANAGER), method, `/identities/${members.id}`, body))
            .status,
        ).toBe(403);
        expect(
          (await call(as(MANAGER), method, `/identities/${outsiders.id}`, body))
            .status,
        ).toBe(404);
      }
      expect(
        await db.identity.count({
          where: { organizationId: ORG, deletedAt: null, disabledAt: null },
        }),
      ).toBe(3);
    });

    it("is paused and turned on by its person or an admin, with a row that names no vault", async () => {
      const computer = await seedComputer(MEMBER);
      const path = `/identities/${computer.id}`;
      const paused = await call(as(MEMBER), "PATCH", path, { paused: true });
      expect([paused.status, paused.json.paused]).toEqual([200, true]);
      const refused = await call(bearer(computer.token), "GET", "/identity");
      expect([refused.status, issueOf(refused)]).toEqual([
        403,
        "identity_paused",
      ]);
      const on = await call(as(OWNER), "PATCH", path, { paused: false });
      expect([on.status, on.json.paused]).toEqual([200, false]);
      expect(
        (await call(bearer(computer.token), "GET", "/identity")).status,
      ).toBe(200);
      const rows = await auditRows("identity");
      expect(rows.map((row) => [row.userId, row.workspaceId])).toEqual([
        [MEMBER, null],
        [OWNER, null],
      ]);
    });

    it("is removed by its person: its auth key stops and its sessions end", async () => {
      const computer = await seedComputer(MEMBER);
      const session = await seedSession(computer.id, computer.authKeyId);
      const others = await seedComputer(OUTSIDER);
      expect(
        (await call(as(OUTSIDER), "DELETE", `/identities/${computer.id}`))
          .status,
      ).toBe(404);
      expect(
        (await call(as(MEMBER), "DELETE", `/identities/${computer.id}`)).status,
      ).toBe(204);
      expect(
        (await call(bearer(computer.token), "GET", "/identity")).status,
      ).toBe(401);
      expect(await endedAt(session)).toBeInstanceOf(Date);
      expect(
        (await call(bearer(others.token), "GET", "/identity")).status,
      ).toBe(200);
      expect(dataOf(await call(as(MEMBER), "GET", "/computers"))).toEqual([]);
    });

    it("gets no auth key from any route: 409 for who can read it, 404 for who cannot", async () => {
      const computer = await seedComputer(MEMBER);
      const path = `/identities/${computer.id}/auth-keys`;
      for (const who of [MEMBER, OWNER, MANAGER]) {
        const res = await call(as(who), "POST", path, { name: "second" });
        expect([who, res.status]).toEqual([who, 409]);
        expect((res.json.error as { message: string }).message).toBe(
          "A computer's auth key is made by onecli login.",
        );
      }
      expect(
        (await call(as(OUTSIDER), "POST", path, { name: "second" })).status,
      ).toBe(404);
      expect(
        await db.identityAuthKey.count({ where: { identityId: computer.id } }),
      ).toBe(1);
      // Its person reads its key, and may revoke it.
      const list = await call(as(MEMBER), "GET", path);
      expect(dataOf(list).map((row) => row.name)).toEqual(["onecli login"]);
      expect(
        (await call(as(MEMBER), "DELETE", `${path}/${computer.authKeyId}`))
          .status,
      ).toBe(204);
    });

    it("stops with its person: a suspended member's computer is refused like a wrong key", async () => {
      const computer = await seedComputer(MEMBER);
      await db.organizationMember.updateMany({
        where: { organizationId: ORG, userId: MEMBER },
        data: { status: "suspended" },
      });
      const refused = await call(bearer(computer.token), "GET", "/identity");
      const wrong = await call(
        bearer(`${computer.token.slice(0, -1)}_`),
        "GET",
        "/identity",
      );
      expect(refused.status).toBe(401);
      expect(refused.json.error).toMatchObject({
        message: (wrong.json.error as { message: string }).message,
      });
    });
  });

  describe("an identity's own calls", () => {
    it("reads itself, its organization and the key that called, and may change nothing", async () => {
      const id = await makeIdentity("ci-runner");
      await makeAuthKey(id, "other");
      const { id: keyId, token } = await makeAuthKey(id, "calling");
      const own = await call(bearer(token), "GET", "/identity");
      expect(own.status).toBe(200);
      expect(own.json).toMatchObject({
        identity: {
          id,
          kind: "vault",
          name: "ci-runner",
          vaultId: VAULT,
          authKeyCount: 2,
          canChange: false,
          // An identity is shown no people: not who made it either. The
          // owner made this one, and a person reading it is told so.
          createdBy: { person: null, keyName: null },
        },
        organization: { id: ORG, name: ORG, slug: `${ORG}-slug` },
        authKey: { id: keyId, name: "calling" },
      });
      expect(Object.keys(own.json).sort()).toEqual([
        "authKey",
        "identity",
        "organization",
      ]);
      expect(JSON.stringify(own.json)).not.toContain("@example.com");
      const byPerson = await call(as(OWNER), "GET", `/identities/${id}`);
      expect(byPerson.json.createdBy).toEqual({
        person: `${OWNER}@example.com`,
        keyName: null,
      });
    });

    it("a computer reads itself with its person and nobody else", async () => {
      const computer = await seedComputer(MEMBER);
      const own = await call(bearer(computer.token), "GET", "/identity");
      expect(own.json.identity).toMatchObject({
        kind: "computer",
        owner: { id: MEMBER },
        createdBy: { person: null, keyName: null },
      });
    });

    it("is refused on the routes for a person, with one answer", async () => {
      const id = await makeIdentity();
      const { id: keyId, token } = await makeAuthKey(id);
      for (const [method, path, body] of [
        ["GET", "/me", undefined],
        ["GET", "/keys", undefined],
        ["DELETE", "/me/key", undefined],
        ["GET", "/computers", undefined],
        ["GET", `/identities/${id}`, undefined],
        ["PATCH", `/identities/${id}`, { paused: false }],
        ["DELETE", `/identities/${id}`, undefined],
        ["GET", `/vaults/${VAULT}/identities`, undefined],
        ["POST", `/vaults/${VAULT}/identities`, { name: "more" }],
        ["GET", `/identities/${id}/auth-keys`, undefined],
        ["POST", `/identities/${id}/auth-keys`, { name: "more" }],
        ["DELETE", `/identities/${id}/auth-keys/${keyId}`, undefined],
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

    it("a computer's auth key revokes itself, and its sessions keep running", async () => {
      const computer = await seedComputer(MEMBER);
      const session = await seedSession(computer.id, computer.authKeyId);
      const res = await call(
        bearer(computer.token),
        "DELETE",
        "/identity/auth-key",
      );
      expect(res.status).toBe(204);
      expect(
        (await call(bearer(computer.token), "GET", "/identity")).status,
      ).toBe(401);
      expect(await endedAt(session)).toBeNull();
      const rows = await auditRows("auth-key");
      expect(rows.at(-1)).toMatchObject({
        action: "delete",
        actorKind: "identity",
        identityId: computer.id,
        userId: null,
        userEmail: null,
        workspaceId: null,
        metadata: { authKeyId: computer.authKeyId },
      });
    });

    it("a vault's identity's auth key cannot revoke itself: it may be in use somewhere else", async () => {
      const id = await makeIdentity();
      const { token } = await makeAuthKey(id);
      const res = await call(bearer(token), "DELETE", "/identity/auth-key");
      expect(res.status).toBe(409);
      expect((res.json.error as { message: string }).message).toBe(
        "This auth key was not made by onecli login.",
      );
      expect((await call(bearer(token), "GET", "/identity")).status).toBe(200);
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
            `/identities/${identityId}/auth-keys`,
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

  describe("a person leaving (removeComputersInTx)", () => {
    it("removes that person's computers in that organization, and nothing else", async () => {
      const laptop = await seedComputer(MEMBER, "laptop");
      const desktop = await seedComputer(MEMBER, "desktop");
      const session = await seedSession(laptop.id, laptop.authKeyId);
      const others = await seedComputer(OUTSIDER);
      // Planted: the same person's computer in another organization. The
      // person left this one only.
      await db.organizationMember.create({
        data: {
          organizationId: OTHER_ORG,
          userId: MEMBER,
          userEmail: `${MEMBER}@example.com`,
          role: "member",
        },
      });
      const elsewhere = await seedComputer(MEMBER, "elsewhere", OTHER_ORG);
      const vaultIdentity = await makeIdentity();
      const vaultKey = await makeAuthKey(vaultIdentity);

      const now = new Date();
      const removed = await db.$transaction((tx) =>
        identities.removeComputersInTx(
          tx,
          { organizationId: ORG, userId: MEMBER },
          now,
        ),
      );
      expect(removed.deleted.map((row) => row.id).sort()).toEqual(
        [laptop.id, desktop.id].sort(),
      );
      expect(removed).toMatchObject({
        revokedAuthKeyCount: 2,
        endedSessionCount: 1,
        endedSessionVaultIds: [VAULT],
      });
      for (const token of [laptop.token, desktop.token]) {
        expect((await call(bearer(token), "GET", "/identity")).status).toBe(
          401,
        );
      }
      expect(await endedAt(session)).toEqual(now);
      for (const token of [others.token, vaultKey.token]) {
        expect((await call(bearer(token), "GET", "/identity")).status).toBe(
          200,
        );
      }
      for (const id of [OTHER_COMPUTER, elsewhere.id]) {
        expect(
          (await db.identity.findUniqueOrThrow({ where: { id } })).deletedAt,
        ).toBeNull();
      }
      expect(
        (
          await db.identityAuthKey.findUniqueOrThrow({
            where: { id: elsewhere.authKeyId },
          })
        ).revokedAt,
      ).toBeNull();
      const [ended] = await auditRows("agent-session");
      expect(ended?.metadata).toMatchObject({
        sessionId: session,
        reason: "member_removed",
        identityId: laptop.id,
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

    it("reads a computer only through its vault, and lists none of its person's", async () => {
      const own = await seedComputer(OWNER, "owners");
      const members = await seedComputer(MEMBER, "members");
      const outsiders = await seedComputer(OUTSIDER, "outsiders");
      const key = await pinnedKey();

      // Control: the same person signed in reads all three, as an admin.
      for (const computer of [own, members, outsiders]) {
        expect(
          (await call(as(OWNER), "GET", `/identities/${computer.id}`)).status,
        ).toBe(200);
      }
      // The key: only the computers of people who can use its vault. The
      // owner and the member can. The outsider cannot.
      for (const [computer, status] of [
        [own, 200],
        [members, 200],
        [outsiders, 404],
      ] as const) {
        const read = await call(key, "GET", `/identities/${computer.id}`);
        expect([computer.id, read.status]).toEqual([computer.id, status]);
        const keys = await call(
          key,
          "GET",
          `/identities/${computer.id}/auth-keys`,
        );
        expect([computer.id, keys.status]).toEqual([computer.id, status]);
      }
      // A computer belongs to no vault, so the key lists none and changes
      // none, its own person's included.
      expect((await call(key, "GET", "/computers")).status).toBe(403);
      const paused = await call(key, "PATCH", `/identities/${own.id}`, {
        paused: true,
      });
      expect(paused.status).toBe(403);
      // And nothing of another vault.
      const elsewhere = await makeIdentity("two", VAULT_2);
      expect((await call(key, "GET", `/identities/${elsewhere}`)).status).toBe(
        404,
      );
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
        await call(as(OWNER), "POST", `/vaults/${VAULT}/identities`, {
          name: "never",
        }),
        await call(as(OWNER), "PATCH", `/identities/${id}`, {
          name: "renamed",
          paused: true,
        }),
        await call(as(OWNER), "DELETE", `/identities/${id}`),
      ]);
      expect(answers.map((answer) => answer.status)).toEqual([500, 500, 500]);
      expect(await db.identity.findMany({ where: { vaultId: VAULT } })).toEqual(
        [before],
      );
    });

    it("with no row written, no auth key is made or revoked, by a person or by itself", async () => {
      const id = await makeIdentity();
      const key = await makeAuthKey(id);
      const session = await seedSession(id, key.id);
      const computer = await seedComputer(MEMBER);
      const path = `/identities/${id}/auth-keys`;
      const answers = await refusingAuditRows(async () => [
        await call(as(OWNER), "POST", path, { name: "never" }),
        await call(as(OWNER), "DELETE", `${path}/${key.id}?endSessions=true`),
        await call(bearer(computer.token), "DELETE", "/identity/auth-key"),
      ]);
      expect(answers.map((answer) => answer.status)).toEqual([500, 500, 500]);
      expect(
        await db.identityAuthKey.findMany({
          where: { organizationId: ORG },
          select: { id: true, revokedAt: true },
          orderBy: { createdAt: "asc" },
        }),
      ).toEqual([
        { id: key.id, revokedAt: null },
        { id: computer.authKeyId, revokedAt: null },
      ]);
      expect(await endedAt(session)).toBeNull();
      // Both keys still work.
      for (const token of [key.token, computer.token]) {
        expect((await call(bearer(token), "GET", "/identity")).status).toBe(
          200,
        );
      }
    });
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
        identities.deleteIdentityInTx(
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
        identities.changeIdentityInTx(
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
