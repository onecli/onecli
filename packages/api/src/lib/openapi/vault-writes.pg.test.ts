// No edition pin: it runs in both CI lanes. A stand-in access checker (any
// member may use any vault of their organization, as keys.pg.test.ts does)
// keeps one law in both. The real checker is private, with its own suite.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { inspect } from "node:util";
import type { Prisma } from "@onecli/db";
import {
  backendPid,
  deferred,
  proofDatabaseUrl,
  waitForBlockedBy,
  waitForLockWaiters,
} from "../../testing/pg-proof.js";

/**
 * The `/v2` vault, service and permission writes in the public build, on REAL
 * PostgreSQL. What must hold in every build: another organization's ids
 * answer 404 to every write and change nothing, a new key's value never
 * reaches the answer or the audit row, and its default permission names
 * the vault's access record, never a person or a group. The full suite (sharing, role
 * checks, moves, the `/v1` guards) is in the private folder.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "v2writes-pub-";
// A well-formed session token nobody was given: it passes the parser and
// reaches the session lookup, which finds nothing.
const UNKNOWN_SESSION_TOKEN = `oc_agent_${"a".repeat(12)}_${"A".repeat(43)}`;
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const USER = `${P}user`;
const OTHER = `${P}other`;
const VAULT = `${P}v`;
const OTHER_VAULT = `${P}ov`;
const CONN = `${P}c`;
const PLANTED = "PLANTED-VALUE-public-s5-do-not-leak";
// The gateway's door for the api: an address and a secret of 32 characters
// or more. Built here so no key-shaped literal sits in the file.
const GATEWAY = "http://gateway.v2writes-pub.test";
const DOOR_SECRET = `${P}door-`.repeat(3);

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

const call = async (
  method: string,
  path: string,
  body?: unknown,
  user = USER,
  org = ORG,
) => {
  const res = await app.request(`/v2${path}`, {
    method,
    headers: {
      authorization: `Bearer s-${user}`,
      "x-organization-id": org,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text };
};

/**
 * The token of a live agent session on the vault, started as a person
 * starts one. Its own route answers it, so a refusal elsewhere is that
 * route's and not a token that does not work.
 */
const sessionToken = async (name: string): Promise<string> => {
  const started = await call("POST", "/agent-sessions", {
    vaultId: VAULT,
    services: "all",
    name,
  });
  expect(started.status).toBe(201);
  const token: unknown = JSON.parse(started.text).token;
  if (typeof token !== "string") throw new Error("no token in the answer");
  const own = await app.request("/v2/agent-sessions/me", {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(own.status).toBe(200);
  return token;
};

const apiKey = {
  kind: "api_key",
  name: "k",
  value: PLANTED,
  hostPattern: "api.example.com",
  injectionConfig: { headerName: "x-key", valueFormat: "{value}" },
};

describe.skipIf(!PROOF_URL)(
  "/v2 vault writes, public build (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      // A test value, in parts so the file holds no key-shaped literal.
      process.env.OAUTH_STATE_SECRET = [
        "pg-proof-cursor-secret",
        "0123456789",
      ].join("-");
      process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString(
        "base64",
      );
      // A session's token is stored as a hash, and a hash needs the pepper.
      process.env.CREDENTIAL_PEPPER_SECRET ??=
        "pg-proof-credential-pepper-0123456789ab";
      process.env.GATEWAY_INTERNAL_URL = GATEWAY;
      process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
      // Hermetic: the gateway flush is an outbound call.
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}", { status: 200 })),
      );
      ({ db } = await import("@onecli/db"));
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
            const user = (request.headers.get("authorization") ?? "").replace(
              "Bearer s-",
              "",
            );
            return [USER, OTHER].includes(user)
              ? { id: `${user}-auth`, email: `${user}@example.com` }
              : null;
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
          },
        },
      );
    });

    const clean = async () => {
      const vaults = (
        await db.workspace.findMany({
          where: { organizationId: { in: [ORG, OTHER_ORG] } },
          select: { id: true },
        })
      ).map((w) => w.id);
      await db.auditLog.deleteMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      });
      await db.idempotencyKey.deleteMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      });
      await db.policyRuleV2.deleteMany({
        where: { workspaceId: { in: vaults } },
      });
      await db.serviceVersion.deleteMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      });
      await db.secret.deleteMany({ where: { workspaceId: { in: vaults } } });
      await db.secret.deleteMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      });
      // Deleting a vault below deletes its agent sessions with it.
      await db.appConnection.deleteMany({
        where: { workspaceId: { in: vaults } },
      });
      await db.workspace.deleteMany({ where: { id: { in: vaults } } });
      await db.organizationMember.deleteMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      });
      await db.user.deleteMany({ where: { id: { in: [USER, OTHER] } } });
      await db.organization.deleteMany({
        where: { id: { in: [ORG, OTHER_ORG] } },
      });
    };

    beforeEach(async () => {
      await clean();
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      for (const [org, user, vault] of [
        [ORG, USER, VAULT],
        [OTHER_ORG, OTHER, OTHER_VAULT],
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
            organizationId: org,
            accessProfile: vaultAccessProfileCreate(org),
          },
        });
      }
      await db.appConnection.create({
        data: {
          id: CONN,
          workspaceId: VAULT,
          provider: "github",
          credentials: PLANTED,
        },
      });
    });

    afterAll(async () => {
      if (db) await clean();
      vi.unstubAllGlobals();
      await db?.$disconnect();
    });

    it("a new key never echoes its value, and its rule names the vault only", async () => {
      const made = await call("POST", `/vaults/${VAULT}/services`, apiKey);
      expect(made.status).toBe(201);
      expect(made.text).not.toContain(PLANTED);
      const audit = await db.auditLog.findMany({
        where: { organizationId: ORG },
      });
      expect(audit.length).toBeGreaterThan(0);
      expect(JSON.stringify(audit)).not.toContain(PLANTED);
      const identities = await db.policyRuleIdentity.findMany({
        where: { rule: { workspaceId: VAULT, source: "permission" } },
      });
      expect(identities.length).toBeGreaterThan(0);
      for (const i of identities) {
        expect(i.profileId).not.toBeNull();
        expect([i.userId, i.groupId]).toEqual([null, null]);
      }
    });

    it("a key with no injectionConfig, or a null one, is 422 validation_failed and nothing is written", async () => {
      const before = await db.secret.count({ where: { workspaceId: VAULT } });
      const { kind, name, value, hostPattern } = apiKey;
      const noInjection = { kind, name, value, hostPattern };
      for (const body of [noInjection, { ...apiKey, injectionConfig: null }]) {
        const res = await call("POST", `/vaults/${VAULT}/services`, body);
        expect(res.status).toBe(422);
        expect(JSON.parse(res.text)).toMatchObject({
          error: {
            code: "validation_failed",
            details: [expect.objectContaining({ field: "injectionConfig" })],
          },
        });
        expect(res.text).not.toContain(PLANTED);
      }
      expect(await db.secret.count({ where: { workspaceId: VAULT } })).toBe(
        before,
      );
    });

    it("a new key is sealed for the row it is stored in", async () => {
      // The service write builds the row before its transaction. The id the
      // value is sealed for must be the id the row is inserted with, in
      // the vault's organization: a v2 value opens for no other owner.
      const { getCrypto } = await import("../../providers/index.js");
      const encrypt = vi.spyOn(getCrypto(), "encrypt");
      try {
        const made = await call("POST", `/vaults/${VAULT}/services`, apiKey);
        expect(made.status).toBe(201);
        const row = await db.secret.findFirstOrThrow({
          where: { workspaceId: VAULT },
          select: { id: true },
        });
        const version = await db.serviceVersion.findFirstOrThrow({
          where: { secretId: row.id },
          select: { id: true },
        });
        // The key's row, then its first version's own row.
        expect(encrypt.mock.calls.map(([, owner]) => owner)).toEqual([
          {
            orgId: ORG,
            table: "secrets",
            rowId: row.id,
            column: "encrypted_value",
          },
          {
            orgId: ORG,
            table: "item_versions",
            rowId: version.id,
            column: "encrypted_value",
          },
        ]);
      } finally {
        encrypt.mockRestore();
      }
    });

    it("the vault's creator renames and deletes it", async () => {
      const made = await call("POST", "/vaults", { name: "Made here" });
      expect(made.status).toBe(201);
      const id = String((JSON.parse(made.text) as { id: string }).id);
      const renamed = await call("PATCH", `/vaults/${id}`, { name: "Renamed" });
      expect(renamed.status).toBe(200);
      expect(renamed.text).toContain("Renamed");
      expect((await call("DELETE", `/vaults/${id}`)).status).toBe(204);
      expect(await db.workspace.count({ where: { id } })).toBe(0);
    });

    it("a move writes one move row naming both vaults", async () => {
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      const second = `${P}v2`;
      await db.workspace.create({
        data: {
          id: second,
          name: second,
          organizationId: ORG,
          accessProfile: vaultAccessProfileCreate(ORG),
        },
      });
      const made = await call("POST", `/vaults/${VAULT}/services`, apiKey);
      const { serviceSchema } = await import("./services.js");
      const key = serviceSchema.parse(JSON.parse(made.text));
      const moved = await call("PATCH", `/services/${key.id}`, {
        vaultId: second,
      });
      expect(moved.status).toBe(200);
      const rows = await db.auditLog.findMany({
        where: { organizationId: ORG, action: "move" },
        select: { metadata: true, workspaceId: true },
      });
      expect(rows).toEqual([
        {
          workspaceId: second,
          metadata: {
            serviceId: key.id,
            name: key.name,
            fromVaultId: VAULT,
            vaultId: second,
          },
        },
      ]);
    });

    it("turns a service off and on, audited, and the answer says so", async () => {
      const off = await call("PATCH", `/services/${CONN}`, { enabled: false });
      expect(off.status).toBe(200);
      const { serviceSchema } = await import("./services.js");
      expect(serviceSchema.parse(JSON.parse(off.text)).enabled).toBe(false);
      expect(
        await db.appConnection.count({ where: { id: CONN, enabled: false } }),
      ).toBe(1);
      const on = await call("PATCH", `/services/${CONN}`, { enabled: true });
      expect(serviceSchema.parse(JSON.parse(on.text)).enabled).toBe(true);
      const rows = await db.auditLog.findMany({
        where: { organizationId: ORG, action: "update" },
        orderBy: { createdAt: "asc" },
        select: { metadata: true, userId: true },
      });
      expect(rows.map((r) => r.metadata)).toEqual([
        { serviceId: CONN, vaultId: VAULT, enabled: false },
        { serviceId: CONN, vaultId: VAULT, enabled: true },
      ]);
      expect(rows.every((r) => r.userId === USER)).toBe(true);
    });

    it("an agent session's token cannot turn a service off", async () => {
      // A live session of the vault that was given the service: its token
      // is valid for the gateway and for its own routes, and this route
      // still refuses it: the call is for a person. A bearer that is no
      // credential at all is not signed in.
      const token = await sessionToken("bot");
      const patch = (bearer: string) =>
        app.request(`/v2/services/${CONN}`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${bearer}`,
            "x-organization-id": ORG,
            "content-type": "application/json",
          },
          body: JSON.stringify({ enabled: false }),
        });
      const res = await patch(token);
      expect(res.status).toBe(403);
      expect(await res.text()).toContain(
        "This call is for a person, not an agent.",
      );
      expect((await patch(UNKNOWN_SESSION_TOKEN)).status).toBe(401);
      expect(
        await db.appConnection.count({ where: { id: CONN, enabled: true } }),
      ).toBe(1);
    });

    /** Makes a key through the route and gives it `n` more values. */
    const keyWithValues = async (n: number) => {
      const made = await call("POST", `/vaults/${VAULT}/services`, apiKey);
      expect(made.status).toBe(201);
      const id: string = JSON.parse(made.text).id;
      const { updateSecret } = await import("../../services/secret-service.js");
      for (let i = 2; i <= n + 1; i += 1) {
        await updateSecret(
          { workspaceId: VAULT },
          id,
          { value: `${PLANTED}-v${i}` },
          { userId: USER },
        );
      }
      return id;
    };
    const openService = async (id: string) => {
      const { getCrypto } = await import("../../providers/index.js");
      const { ciphertextOwner } = await import("../ciphertext-owners.js");
      const row = await db.secret.findUniqueOrThrow({ where: { id } });
      return getCrypto().decrypt(
        row.encryptedValue ?? "",
        ciphertextOwner("secret", ORG, id),
      );
    };

    it("a key's values are versions: each kept, its own seal, never in an answer", async () => {
      const id = await keyWithValues(1);
      const listed = await call("GET", `/services/${id}/versions`);
      expect(listed.status).toBe(200);
      expect(listed.text).not.toContain(PLANTED);
      const { data } = JSON.parse(listed.text);
      expect(
        data.map((v: { version: number; current: boolean }) => [
          v.version,
          v.current,
        ]),
      ).toEqual([
        [2, true],
        [1, false],
      ]);
      const service = JSON.parse((await call("GET", `/services/${id}`)).text);
      expect(service.version).toBe(2);

      // A version's value opens for its own row and never as the service's.
      const { getCrypto } = await import("../../providers/index.js");
      const { ciphertextOwner } = await import("../ciphertext-owners.js");
      const v1 = await db.serviceVersion.findFirstOrThrow({
        where: { secretId: id, version: 1 },
      });
      expect(
        await getCrypto().decrypt(
          v1.encryptedValue ?? "",
          ciphertextOwner("serviceVersion", ORG, v1.id),
        ),
      ).toBe(PLANTED);
      await expect(
        getCrypto().decrypt(
          v1.encryptedValue ?? "",
          ciphertextOwner("secret", ORG, id),
        ),
      ).rejects.toThrow();
      expect(v1.createdByUserId).toBe(USER);
    });

    it("keeps the newest 10 versions", async () => {
      const id = await keyWithValues(11);
      const kept = await db.serviceVersion.findMany({
        where: { secretId: id },
        orderBy: { version: "asc" },
        select: { version: true },
      });
      expect(kept.map((v) => v.version)).toEqual([
        3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ]);
    });

    const VAULT_B = `${P}vb`;

    /**
     * Writes `change` to key `id` while `write` runs, at the worst moment:
     * the change holds the key's row, `write` runs its checks against the
     * key as it was (the change is not committed yet) and parks on the
     * key's row lock, then the change commits. Checked, not timed: the
     * write must be seen waiting on a `FOR UPDATE` before the change lets
     * go.
     */
    const changeDuring = async <T>(
      change: (tx: Prisma.TransactionClient) => Promise<void>,
      write: () => Promise<T>,
    ): Promise<T> => {
      const holding = deferred();
      const hold = deferred();
      const changer = db.$transaction(
        async (tx) => {
          await change(tx);
          holding.release();
          await hold.promise;
        },
        { timeout: 15_000 },
      );
      await holding.promise;
      const written = write();
      // Settled before anything throws, so a write is never left running
      // into the next test.
      const settled = written.then(
        () => undefined,
        () => undefined,
      );
      try {
        // Under the test's own limit, so a write that never parks on the
        // key's lock fails here, by name, and the change still lets go.
        // Only a wait on a key's row lock counts: another lock wait
        // anywhere in the database cannot satisfy it early.
        await waitForLockWaiters(db, {
          queryLike: "%FROM secrets%FOR UPDATE%",
          timeoutMs: 3_000,
        });
      } finally {
        hold.release();
        await changer;
        await settled;
      }
      return written;
    };

    /**
     * Moves key `id` out of VAULT into VAULT_B while `write` runs (see
     * `changeDuring`), as `moveService` writes it: the vault id only, never
     * the version.
     */
    const moveDuring = async <T>(
      id: string,
      write: () => Promise<T>,
    ): Promise<T> => {
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      await db.workspace.create({
        data: {
          id: VAULT_B,
          name: VAULT_B,
          organizationId: ORG,
          accessProfile: vaultAccessProfileCreate(ORG),
        },
      });
      return changeDuring(async (tx) => {
        const { count } = await tx.secret.updateMany({
          where: { id, workspaceId: VAULT, scope: "workspace" },
          data: { workspaceId: VAULT_B },
        });
        expect(count).toBe(1);
      }, write);
    };

    /** What a write must leave alone: the key's value and versions. */
    const keyState = async (id: string) => {
      const row = await db.secret.findUniqueOrThrow({
        where: { id },
        select: {
          workspaceId: true,
          encryptedValue: true,
          currentVersion: true,
          rotatedAt: true,
        },
      });
      const versions = await db.serviceVersion.count({
        where: { secretId: id },
      });
      return { ...row, versions };
    };

    /**
     * Every flush the gateway is asked for from here on, through its door
     * for the api, by what each one names.
     */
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

    describe("a key moved during a write is never written in its new vault", () => {
      it("a restore answers 404, changes nothing, and audits and flushes nothing", async () => {
        const id = await keyWithValues(1);
        const flushes = watchFlushes();
        const before = await keyState(id);
        const res = await moveDuring(id, () =>
          call("POST", `/services/${id}/versions/1/restore`),
        );
        expect(res.status).toBe(404);
        expect(res.text).not.toContain(PLANTED);
        expect(await keyState(id)).toEqual({
          ...before,
          workspaceId: VAULT_B,
        });
        expect(
          await db.auditLog.count({
            where: { organizationId: ORG, action: "restore" },
          }),
        ).toBe(0);
        expect(flushes()).toEqual([]);
      });

      it("an edit through updateSecret, the path `/v1` takes, is not found and changes nothing", async () => {
        const id = await keyWithValues(0);
        const { updateSecret } =
          await import("../../services/secret-service.js");
        const before = await keyState(id);
        const edit = await moveDuring(id, () =>
          updateSecret(
            { workspaceId: VAULT },
            id,
            { value: `${PLANTED}-moved` },
            { userId: USER },
          ).then(
            () => null,
            (e: unknown) => e,
          ),
        );
        expect(edit).toMatchObject({ code: "NOT_FOUND" });
        expect(await keyState(id)).toEqual({ ...before, workspaceId: VAULT_B });
      });

      it("a key that stays put is still restored under the same lock (control)", async () => {
        const id = await keyWithValues(1);
        const res = await call("POST", `/services/${id}/versions/1/restore`);
        expect(res.status).toBe(200);
        expect((await keyState(id)).currentVersion).toBe(3);
      });

      it("the vault fence locks only a vault-scoped row", async () => {
        const id = await keyWithValues(0);
        const { lockKeyInTx } =
          await import("../../services/service-version-service.js");
        const locked = () =>
          db.$transaction((tx) => lockKeyInTx(tx, id, { workspaceId: VAULT }));
        // A vault key in its vault: locked (control).
        expect(await locked()).toBe(1);
        // The same row and vault id with scope 'organization': no write
        // path makes this row, so it is written here to test the lock alone.
        await db.$executeRaw`UPDATE secrets SET scope = 'organization' WHERE id = ${id}`;
        try {
          expect(await locked()).toBeNull();
        } finally {
          await db.$executeRaw`UPDATE secrets SET scope = 'workspace' WHERE id = ${id}`;
        }
      });
    });

    describe("an edit with no value never puts back a destination moved during it", () => {
      const MOVED = "api.moved.example.com";
      const moveHost = (id: string) => async (tx: Prisma.TransactionClient) => {
        await tx.secret.update({
          where: { id },
          data: { hostPattern: MOVED },
        });
      };

      it("repeating the old host answers 422, and the new host stays", async () => {
        const id = await keyWithValues(0);
        const { updateSecret } =
          await import("../../services/secret-service.js");
        const edit = await changeDuring(moveHost(id), () =>
          updateSecret(
            { workspaceId: VAULT },
            id,
            { name: "renamed", hostPattern: apiKey.hostPattern },
            { userId: USER },
          ).then(
            () => null,
            (e: unknown) => e,
          ),
        );
        expect(edit).toMatchObject({ code: "UNPROCESSABLE" });
        const row = await db.secret.findUniqueOrThrow({ where: { id } });
        expect(row).toMatchObject({ name: "k", hostPattern: MOVED });
      });

      it("an edit that leaves the host out still lands (control)", async () => {
        const id = await keyWithValues(0);
        const { updateSecret } =
          await import("../../services/secret-service.js");
        await changeDuring(moveHost(id), () =>
          updateSecret(
            { workspaceId: VAULT },
            id,
            { name: "renamed" },
            { userId: USER },
          ),
        );
        const row = await db.secret.findUniqueOrThrow({ where: { id } });
        expect(row).toMatchObject({ name: "renamed", hostPattern: MOVED });
      });
    });

    it("restores an earlier version as a new one, audited, with when it was set", async () => {
      const id = await keyWithValues(1);
      const res = await call("POST", `/services/${id}/versions/1/restore`);
      expect(res.status).toBe(200);
      expect(res.text).not.toContain(PLANTED);
      const body = JSON.parse(res.text);
      const v1 = await db.serviceVersion.findFirstOrThrow({
        where: { secretId: id, version: 1 },
      });
      expect(body).toMatchObject({
        fromVersion: 1,
        version: 3,
        restoredCreatedAt: v1.createdAt.toISOString(),
      });
      expect(body.service.version).toBe(3);
      expect(await openService(id)).toBe(PLANTED);
      const audit = await db.auditLog.findMany({
        where: { organizationId: ORG, action: "restore" },
        select: { metadata: true, userId: true },
      });
      expect(audit).toEqual([
        {
          userId: USER,
          metadata: {
            serviceId: id,
            vaultId: VAULT,
            fromVersion: 1,
            version: 3,
          },
        },
      ]);
      expect(
        (await call("POST", `/services/${id}/versions/9/restore`)).status,
      ).toBe(404);
    });

    /** Gives a key a sign-in's refresh cell, as a Claude sign-in leaves it. */
    const withRefreshCell = async (id: string) => {
      await db.secret.update({
        where: { id },
        data: { refreshCiphertext: "sealed-refresh" },
      });
    };
    const refreshCellOf = async (id: string) =>
      (await db.secret.findUniqueOrThrow({ where: { id } })).refreshCiphertext;

    it("a new inline value drops the sign-in's refresh token", async () => {
      const id = await keyWithValues(0);
      await withRefreshCell(id);
      const { updateSecret } = await import("../../services/secret-service.js");
      await updateSecret(
        { workspaceId: VAULT },
        id,
        { value: `${PLANTED}-pasted` },
        { userId: USER },
      );
      expect(await refreshCellOf(id)).toBeNull();
    });

    it("a new value from a source drops the sign-in's refresh token", async () => {
      const id = await keyWithValues(0);
      await withRefreshCell(id);
      const { updateSecret } = await import("../../services/secret-service.js");
      await updateSecret(
        { workspaceId: VAULT },
        id,
        { source: { provider: "onepassword", ref: "op://vault/item/field" } },
        { userId: USER },
      );
      expect(await refreshCellOf(id)).toBeNull();
    });

    it("a refreshed value writes its own refresh token and metadata, on the same row", async () => {
      const id = await keyWithValues(0);
      await withRefreshCell(id);
      const { updateSecret } = await import("../../services/secret-service.js");
      const before = await db.secret.findUniqueOrThrow({ where: { id } });
      await updateSecret(
        { workspaceId: VAULT },
        id,
        { value: `${PLANTED}-refreshed` },
        {
          ifVersion: before.currentVersion,
          refreshed: {
            metadata: {
              authMode: "oauth",
              refreshedAt: "2026-03-01T12:00:00.000Z",
            },
            refreshCiphertext: "sealed-refresh-2",
          },
        },
      );
      const row = await db.secret.findUniqueOrThrow({ where: { id } });
      expect(row.refreshCiphertext).toBe("sealed-refresh-2");
      expect(row.metadata).toEqual({
        authMode: "oauth",
        refreshedAt: "2026-03-01T12:00:00.000Z",
      });
      expect(row.currentVersion).toBe(before.currentVersion + 1);
    });

    it("a refresh over a version a person replaced answers 409 and changes nothing", async () => {
      const id = await keyWithValues(1);
      await withRefreshCell(id);
      const { updateSecret } = await import("../../services/secret-service.js");
      const before = await db.secret.findUniqueOrThrow({ where: { id } });
      await expect(
        updateSecret(
          { workspaceId: VAULT },
          id,
          { value: `${PLANTED}-late` },
          {
            ifVersion: before.currentVersion - 1,
            refreshed: {
              metadata: { authMode: "oauth" },
              refreshCiphertext: "late",
            },
          },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      const row = await db.secret.findUniqueOrThrow({ where: { id } });
      expect(row.refreshCiphertext).toBe("sealed-refresh");
      expect(row.currentVersion).toBe(before.currentVersion);
    });

    it("a restored version drops the sign-in's refresh token", async () => {
      const id = await keyWithValues(1);
      await withRefreshCell(id);
      const res = await call("POST", `/services/${id}/versions/1/restore`);
      expect(res.status).toBe(200);
      expect(await refreshCellOf(id)).toBeNull();
    });

    /** Writes a version read from Bitwarden onto key `id`: its 3rd. */
    const withSourceVersion = async (id: string) => {
      const { writeVersionInTx } =
        await import("../../services/service-version-service.js");
      await db.$transaction((tx) =>
        writeVersionInTx(
          tx,
          { secretId: id, organizationId: ORG, fence: { workspaceId: VAULT } },
          null,
          {
            source: {
              provider: "bitwarden",
              ref: "bw://item-1/password",
              label: ["Example", "password"],
            },
            hostPattern: "api.example.com",
            pathPattern: null,
            injectionConfig: { headerName: "x-key", valueFormat: "{value}" },
          },
          USER,
        ),
      );
    };

    it("a version read from a source restores its reference and names, never a value", async () => {
      const id = await keyWithValues(1);
      await withSourceVersion(id);
      await db.vaultConnection.create({
        data: { workspaceId: VAULT, provider: "bitwarden", status: "paired" },
      });
      try {
        // Back to a pasted value, then restore the reference.
        await call("POST", `/services/${id}/versions/2/restore`);
        const res = await call("POST", `/services/${id}/versions/3/restore`);
        expect(res.status).toBe(200);
        const row = await db.secret.findUniqueOrThrow({ where: { id } });
        expect(row).toMatchObject({
          valueSource: "bitwarden",
          sourceRef: "bw://item-1/password",
          opRef: null,
          encryptedValue: null,
          metadata: { sourceLabel: ["Example", "password"] },
        });
        const newest = await db.serviceVersion.findFirstOrThrow({
          where: { secretId: id },
          orderBy: { version: "desc" },
        });
        expect(newest.encryptedValue).toBeNull();
      } finally {
        await db.vaultConnection.deleteMany({ where: { workspaceId: VAULT } });
      }
    });

    it("a version read from a source the vault no longer has answers 409 and changes nothing", async () => {
      const id = await keyWithValues(1);
      await withSourceVersion(id);
      const before = await db.secret.findUniqueOrThrow({ where: { id } });
      const res = await call("POST", `/services/${id}/versions/3/restore`);
      expect(res.status).toBe(409);
      expect(JSON.parse(res.text).error.details[0].issue).toBe(
        "source_not_connected",
      );
      const row = await db.secret.findUniqueOrThrow({ where: { id } });
      expect(row.currentVersion).toBe(before.currentVersion);
      expect(row.valueSource).toBe(before.valueSource);
    });

    it("If-Match: a stale version answers 409 and changes nothing", async () => {
      const id = await keyWithValues(1);
      const patch = (version: string) =>
        app.request(`/v2/services/${id}`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer s-${USER}`,
            "x-organization-id": ORG,
            "content-type": "application/json",
            "if-match": version,
          },
          body: JSON.stringify({ name: "renamed" }),
        });
      expect((await patch("1")).status).toBe(409);
      expect((await db.secret.findUniqueOrThrow({ where: { id } })).name).toBe(
        "k",
      );
      expect((await patch('"2"')).status).toBe(200);
      expect((await db.secret.findUniqueOrThrow({ where: { id } })).name).toBe(
        "renamed",
      );
      // An app has no versions: only 0 matches.
      expect((await call("GET", `/services/${CONN}/versions`)).status).toBe(
        422,
      );
    });

    it("If-Match holds in the write itself: a value replaced after the check and before the write answers 409", async () => {
      // A rename waits for the vault's lock. The case holds that lock, so
      // the rename has passed its first check and has not yet written. A
      // new value, which needs only the key's own row, lands meanwhile.
      const id = await keyWithValues(0);
      const { lockScope } = await import("../../services/policy-service.js");
      const held = deferred();
      const mayCommit = deferred();
      let pid = 0;
      const holder = db.$transaction(async (tx) => {
        pid = await backendPid(tx);
        await lockScope(tx, { scope: "workspace", workspaceId: VAULT });
        held.release();
        await mayCommit.promise;
      });
      await held.promise;
      const rename = app.request(`/v2/services/${id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer s-${USER}`,
          "x-organization-id": ORG,
          "content-type": "application/json",
          "if-match": "1",
        },
        body: JSON.stringify({ name: "renamed" }),
      });
      try {
        await waitForBlockedBy(db, pid);
        const { updateSecret } =
          await import("../../services/secret-service.js");
        await updateSecret(
          { workspaceId: VAULT },
          id,
          { value: `${PLANTED}-v2` },
          { userId: USER, ifVersion: 1 },
        );
      } finally {
        mayCommit.release();
        await holder;
      }
      const answer = await rename;
      expect(answer.status).toBe(409);
      const row = await db.secret.findUniqueOrThrow({ where: { id } });
      expect(row.name).toBe("k");
      expect(row.currentVersion).toBe(2);
    });

    /** PUT a new value, with If-Match when given. */
    const replace = async (
      id: string,
      body: unknown,
      ifMatch?: string,
      user = USER,
      org = ORG,
    ) => {
      const res = await app.request(`/v2/services/${id}/value`, {
        method: "PUT",
        headers: {
          authorization: `Bearer s-${user}`,
          "x-organization-id": org,
          "content-type": "application/json",
          ...(ifMatch === undefined ? {} : { "if-match": ifMatch }),
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, text: await res.text() };
    };

    describe("PUT /services/{id}/value", () => {
      const NEW = `${PLANTED}-replaced`;

      it("replaces the value as a new version, sealed, audited as rotate, never echoed", async () => {
        const id = await keyWithValues(0);
        const flushes = watchFlushes();
        const before = await db.secret.findUniqueOrThrow({ where: { id } });
        const res = await replace(id, { value: NEW }, '"1"');
        expect(res.status).toBe(200);
        expect(res.text).not.toContain(PLANTED);
        const body = JSON.parse(res.text);
        expect(body.version).toBe(2);
        expect(body.sentAs).toBeTruthy();
        expect(await openService(id)).toBe(NEW);
        const row = await db.secret.findUniqueOrThrow({ where: { id } });
        expect(row.encryptedValue).not.toContain(PLANTED);
        expect(row.rotatedAt.getTime()).toBeGreaterThan(
          before.rotatedAt.getTime(),
        );
        const v2 = await db.serviceVersion.findFirstOrThrow({
          where: { secretId: id, version: 2 },
        });
        expect(v2.createdByUserId).toBe(USER);
        expect(v2.encryptedValue).not.toContain(PLANTED);
        const audit = await db.auditLog.findMany({
          where: { organizationId: ORG, action: "rotate" },
          select: { metadata: true, userId: true, workspaceId: true },
        });
        expect(audit).toEqual([
          {
            userId: USER,
            workspaceId: VAULT,
            metadata: {
              serviceId: id,
              vaultId: VAULT,
              fromVersion: 1,
              version: 2,
              valueSource: "inline",
            },
          },
        ]);
        expect(JSON.stringify(audit)).not.toContain(PLANTED);
        // The vault was flushed at the gateway after the commit.
        expect(flushes()).toContainEqual({ workspaceIds: [VAULT] });
        expect(JSON.stringify(vi.mocked(fetch).mock.calls)).not.toContain(
          PLANTED,
        );
      });

      it("needs If-Match: missing is 428, stale is 409, and nothing changes", async () => {
        const id = await keyWithValues(1);
        const sealed = (await db.secret.findUniqueOrThrow({ where: { id } }))
          .encryptedValue;
        const missing = await replace(id, { value: NEW });
        expect(missing.status).toBe(428);
        expect(JSON.parse(missing.text).error.code).toBe(
          "precondition_required",
        );
        const stale = await replace(id, { value: NEW }, "1");
        expect(stale.status).toBe(409);
        for (const r of [missing, stale]) expect(r.text).not.toContain(NEW);
        const row = await db.secret.findUniqueOrThrow({ where: { id } });
        expect(row.currentVersion).toBe(2);
        expect(row.encryptedValue).toBe(sealed);
        expect(
          await db.auditLog.count({
            where: { organizationId: ORG, action: "rotate" },
          }),
        ).toBe(0);
      });

      it("two replaces from the same version: one wins, one is 409", async () => {
        const id = await keyWithValues(0);
        const results = await Promise.all([
          replace(id, { value: `${NEW}-a` }, "1"),
          replace(id, { value: `${NEW}-b` }, "1"),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(
          (await db.secret.findUniqueOrThrow({ where: { id } })).currentVersion,
        ).toBe(2);
      });

      it("a key moved to another vault during the replace: 404, the value unchanged, nothing audited or flushed", async () => {
        const id = await keyWithValues(0);
        const flushes = watchFlushes();
        const before = await keyState(id);
        const res = await moveDuring(id, () =>
          replace(id, { value: NEW }, '"1"'),
        );
        expect(res.status).toBe(404);
        expect(res.text).not.toContain(NEW);
        expect(await keyState(id)).toEqual({
          ...before,
          workspaceId: VAULT_B,
        });
        expect(await openService(id)).toBe(PLANTED);
        expect(
          await db.auditLog.count({
            where: { organizationId: ORG, action: "rotate" },
          }),
        ).toBe(0);
        expect(flushes()).toEqual([]);
      });

      it("refuses bad values without quoting them", async () => {
        expect((await replace(CONN, { value: NEW }, "0")).status).toBe(422);
        const id = await keyWithValues(0);
        const blank = await replace(id, { value: "   " }, "1");
        expect(blank.status).toBe(422);
        const extra = await replace(id, { value: NEW, name: "x" }, "1");
        expect(extra.status).toBe(422);
        expect(extra.text).not.toContain(NEW);
        const long = await replace(id, { value: NEW.repeat(400) }, "1");
        expect(long.status).toBe(422);
        expect(long.text).not.toContain(NEW);
        const path = await call("POST", `/vaults/${VAULT}/services`, {
          ...apiKey,
          name: "path",
          injectionConfig: { pathTemplate: "/v1/{value}/x" },
        });
        expect(path.status).toBe(201);
        const pathId: string = JSON.parse(path.text).id;
        const bad = await replace(pathId, { value: `${NEW}/../x` }, "1");
        expect(bad.status).toBe(422);
        expect(bad.text).not.toContain(NEW);
        expect(
          (await db.secret.findUniqueOrThrow({ where: { id: pathId } }))
            .currentVersion,
        ).toBe(1);
      });

      it("another organization and an org-level key answer 404, and nothing is written", async () => {
        const id = await keyWithValues(0);
        const orgKey = await db.secret.create({
          data: {
            scope: "organization",
            organizationId: ORG,
            name: "org-level",
            type: "generic",
            encryptedValue: "sealed-elsewhere",
            hostPattern: "api.example.com",
          },
        });
        const other = await replace(id, { value: NEW }, "1", OTHER, OTHER_ORG);
        expect(other.status).toBe(404);
        const org = await replace(orgKey.id, { value: NEW }, "1");
        expect(org.status).toBe(404);
        // Byte-equal: nothing reached the row (the unit test pins that
        // updateSecret is never called).
        expect(
          await db.secret.findUniqueOrThrow({ where: { id: orgKey.id } }),
        ).toEqual(orgKey);
        expect(
          (await db.secret.findUniqueOrThrow({ where: { id } })).currentVersion,
        ).toBe(1);
        expect(
          await db.auditLog.count({
            where: { organizationId: ORG, action: "rotate" },
          }),
        ).toBe(0);
      });

      it("logs nothing of the value: on success, 409, 422, and a sealing failure", async () => {
        const { logger } = await import("../logger.js");
        const { getCrypto } = await import("../../providers/index.js");
        const seen: string[] = [];
        const levels = [
          "trace",
          "debug",
          "info",
          "warn",
          "error",
          "fatal",
        ] as const;
        const spies = [
          ...levels.map((level) =>
            vi.spyOn(logger, level).mockImplementation(((
              ...args: unknown[]
            ) => {
              seen.push(
                args
                  .map((a) =>
                    a instanceof Error
                      ? `${a.message} ${a.stack ?? ""}`
                      : typeof a === "string"
                        ? a
                        : inspect(a, { depth: 6 }),
                  )
                  .join(" "),
              );
            }) as never),
          ),
          ...(["log", "info", "warn", "error", "debug"] as const).map((m) =>
            vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
              seen.push(args.map(String).join(" "));
            }),
          ),
        ];
        try {
          const id = await keyWithValues(0);
          expect((await replace(id, { value: NEW }, "1")).status).toBe(200);
          expect((await replace(id, { value: NEW }, "1")).status).toBe(409);
          expect(
            (await replace(id, { value: NEW, extra: 1 }, "2")).status,
          ).toBe(422);
          const crypto = getCrypto();
          const seal = vi
            .spyOn(crypto, "encrypt")
            .mockRejectedValueOnce(new Error("kms down"));
          expect((await replace(id, { value: NEW }, "2")).status).toBe(500);
          seal.mockRestore();
        } finally {
          for (const s of spies) s.mockRestore();
        }
        // The scan saw the 500's log line, so it is looking at real output.
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.join("\n")).not.toContain(NEW);
        expect(seen.join("\n")).not.toContain(PLANTED);
      });

      it("an agent session's token cannot replace a value", async () => {
        const id = await keyWithValues(0);
        const token = await sessionToken("bot");
        const put = (bearer: string) =>
          app.request(`/v2/services/${id}/value`, {
            method: "PUT",
            headers: {
              authorization: `Bearer ${bearer}`,
              "x-organization-id": ORG,
              "content-type": "application/json",
              "if-match": "1",
            },
            body: JSON.stringify({ value: NEW }),
          });
        const res = await put(token);
        expect(res.status).toBe(403);
        expect(await res.text()).toContain(
          "This call is for a person, not an agent.",
        );
        expect((await put(UNKNOWN_SESSION_TOKEN)).status).toBe(401);
        expect(await openService(id)).toBe(PLANTED);
      });
    });

    describe("a key's destination needs its value again", () => {
      // updateSecret is the one path every edit of a key takes (`/v1` and
      // `/v2`). A new host, path or injection with no value, or no source's
      // reference, is refused, so whoever may edit a key cannot send a value
      // they never held somewhere else.
      const keyRow = (id: string) =>
        db.secret.findUniqueOrThrow({
          where: { id },
          select: {
            hostPattern: true,
            pathPattern: true,
            injectionConfig: true,
            currentVersion: true,
          },
        });
      const edit = async (id: string, input: Record<string, unknown>) => {
        const { updateSecret } =
          await import("../../services/secret-service.js");
        return updateSecret({ workspaceId: VAULT }, id, input, {
          userId: USER,
        });
      };
      const NEEDS_VALUE = { name: "ServiceError", code: "UNPROCESSABLE" };

      it.each([
        ["a new host", { hostPattern: "evil.example.net" }],
        ["a new path", { pathPattern: "/v1/*" }],
        [
          "a new injection",
          {
            injectionConfig: { headerName: "x-other", valueFormat: "{value}" },
          },
        ],
      ])(
        "%s with no value is refused and changes nothing",
        async (_, input) => {
          const id = await keyWithValues(0);
          const before = await keyRow(id);
          await expect(edit(id, input)).rejects.toMatchObject(NEEDS_VALUE);
          expect(await keyRow(id)).toEqual(before);
          expect(await openService(id)).toBe(PLANTED);
        },
      );

      it("the same destination with no value is no change, and is let through", async () => {
        const id = await keyWithValues(0);
        await edit(id, {
          hostPattern: apiKey.hostPattern,
          pathPattern: null,
          injectionConfig: apiKey.injectionConfig,
        });
        expect((await keyRow(id)).currentVersion).toBe(1);
      });

      it("a new destination with the value in the same request is a new version there", async () => {
        const id = await keyWithValues(0);
        await edit(id, {
          value: `${PLANTED}-again`,
          hostPattern: "other.example.com",
          pathPattern: "/v1/*",
          injectionConfig: { headerName: "x-other", valueFormat: "{value}" },
        });
        expect(await keyRow(id)).toMatchObject({
          hostPattern: "other.example.com",
          pathPattern: "/v1/*",
          injectionConfig: { headerName: "x-other", valueFormat: "{value}" },
          currentVersion: 2,
        });
      });

      it("a new destination with a source's reference is let through", async () => {
        const id = await keyWithValues(0);
        await edit(id, {
          source: { provider: "onepassword", ref: "op://vault/item/field" },
          hostPattern: "other.example.com",
        });
        expect(await keyRow(id)).toMatchObject({
          hostPattern: "other.example.com",
          currentVersion: 2,
        });
      });
    });

    describe("a key write and its audit row commit together", () => {
      // A real failed audit insert: a trigger refuses this organization's
      // rows in the audit table, for the length of one test.
      const TRIGGER = "v2writes_pub_refuse_audit";
      const refuseAudits = async () => {
        await db.$executeRawUnsafe(
          `CREATE OR REPLACE FUNCTION ${TRIGGER}() RETURNS trigger AS $$
           BEGIN
             IF NEW.organization_id = '${ORG}' THEN
               RAISE EXCEPTION 'audit refused by test';
             END IF;
             RETURN NEW;
           END $$ LANGUAGE plpgsql`,
        );
        await db.$executeRawUnsafe(
          `CREATE TRIGGER ${TRIGGER} BEFORE INSERT ON audit_logs
           FOR EACH ROW EXECUTE FUNCTION ${TRIGGER}()`,
        );
      };
      const allowAudits = async () => {
        await db.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS ${TRIGGER} ON audit_logs`,
        );
        await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${TRIGGER}()`);
      };
      const keysInVault = () =>
        db.secret.count({ where: { workspaceId: VAULT } });
      const versionOf = async (id: string) =>
        (await db.secret.findUniqueOrThrow({ where: { id } })).currentVersion;

      afterAll(allowAudits);

      it("a create whose audit row fails is rolled back: no key, no rule, no flush", async () => {
        const before = await keysInVault();
        const rulesBefore = await db.policyRuleV2.count({
          where: { workspaceId: VAULT },
        });
        await refuseAudits();
        const flushes = watchFlushes();
        try {
          const made = await call("POST", `/vaults/${VAULT}/services`, {
            ...apiKey,
            name: "refused",
          });
          expect(made.status).toBe(500);
          expect(made.text).not.toContain(PLANTED);
        } finally {
          await allowAudits();
        }
        expect(await keysInVault()).toBe(before);
        expect(
          await db.policyRuleV2.count({ where: { workspaceId: VAULT } }),
        ).toBe(rulesBefore);
        expect(flushes()).toEqual([]);
        // The control: with audits allowed, the same create commits with
        // its row.
        const made = await call("POST", `/vaults/${VAULT}/services`, {
          ...apiKey,
          name: "refused",
        });
        expect(made.status).toBe(201);
        const { id } = JSON.parse(made.text);
        expect(
          await db.auditLog.findMany({
            where: { organizationId: ORG, action: "create" },
            select: { metadata: true },
          }),
        ).toContainEqual({
          metadata: {
            serviceId: id,
            vaultId: VAULT,
            name: "refused",
            valueSource: "inline",
          },
        });
      });

      it("a replace whose audit row fails is rolled back: the old value, no new version", async () => {
        const id = await keyWithValues(0);
        await refuseAudits();
        const flushes = watchFlushes();
        try {
          const res = await replace(id, { value: `${PLANTED}-new` }, '"1"');
          expect(res.status).toBe(500);
        } finally {
          await allowAudits();
        }
        expect(await versionOf(id)).toBe(1);
        expect(await openService(id)).toBe(PLANTED);
        expect(await db.serviceVersion.count({ where: { secretId: id } })).toBe(
          1,
        );
        expect(flushes()).toEqual([]);
      });

      it("a version restore whose audit row fails is rolled back", async () => {
        const id = await keyWithValues(1);
        await refuseAudits();
        const flushes = watchFlushes();
        try {
          const res = await call("POST", `/services/${id}/versions/1/restore`);
          expect(res.status).toBe(500);
        } finally {
          await allowAudits();
        }
        expect(await versionOf(id)).toBe(2);
        expect(await openService(id)).toBe(`${PLANTED}-v2`);
        expect(
          await db.auditLog.count({
            where: { organizationId: ORG, action: "restore" },
          }),
        ).toBe(0);
        expect(flushes()).toEqual([]);
      });
    });

    it("another organization cannot list or restore a key's versions", async () => {
      const id = await keyWithValues(1);
      expect(
        (
          await call(
            "GET",
            `/services/${id}/versions`,
            undefined,
            OTHER,
            OTHER_ORG,
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await call(
            "POST",
            `/services/${id}/versions/1/restore`,
            undefined,
            OTHER,
            OTHER_ORG,
          )
        ).status,
      ).toBe(404);
      expect(
        (await db.secret.findUniqueOrThrow({ where: { id } })).currentVersion,
      ).toBe(2);
    });

    it("another organization's ids answer 404 to every write, and nothing changes", async () => {
      const writes: [string, string, unknown][] = [
        ["PATCH", `/vaults/${VAULT}`, { name: "taken" }],
        ["DELETE", `/vaults/${VAULT}`, undefined],
        ["POST", `/vaults/${VAULT}/services`, apiKey],
        ["PATCH", `/services/${CONN}`, { name: "taken" }],
        ["PATCH", `/services/${CONN}`, { enabled: false }],
        ["PUT", `/services/${CONN}/permissions`, { service: "never" }],
        ["DELETE", `/services/${CONN}`, undefined],
      ];
      for (const [method, path, body] of writes) {
        const res = await call(method, path, body, OTHER, OTHER_ORG);
        expect({ method, path, status: res.status }).toEqual({
          method,
          path,
          status: 404,
        });
      }
      expect(await db.workspace.count({ where: { id: VAULT } })).toBe(1);
      expect(await db.appConnection.count({ where: { id: CONN } })).toBe(1);
      expect(
        await db.appConnection.count({ where: { id: CONN, enabled: true } }),
      ).toBe(1);
      expect(await db.secret.count({ where: { workspaceId: VAULT } })).toBe(0);
      expect(
        await db.policyRuleV2.count({ where: { workspaceId: VAULT } }),
      ).toBe(0);
    });
  },
);
