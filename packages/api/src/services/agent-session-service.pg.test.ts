import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";
import type {
  PersonSessionCaller,
  SessionCaller,
} from "./agent-session-service.js";

/**
 * Agent sessions on REAL PostgreSQL: starting one, what it is given, when
 * it ends, who may change it, and when its token checks out.
 *
 * Another organization holds a vault, a key service and a session of its
 * own in every test, so each fence is proved against rows that exist.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

const P = "agsess-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}org-2`;
const ORGS = [ORG, OTHER_ORG];
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const BARE_VAULT = `${P}bare-vault`;
const OTHER_VAULT = `${P}other-vault`;
const VAULTS = [VAULT, VAULT_2, BARE_VAULT, OTHER_VAULT];
const USER = `${P}user`;
const MATE = `${P}mate`;
const OTHER_USER = `${P}other-user`;
const USERS = [USER, MATE, OTHER_USER];
const KEY_A = `${P}key-a`;
const APP_A = `${P}app-a`;
const ORG_KEY = `${P}org-key`;
const VAULT_2_KEY = `${P}vault-2-key`;
const OTHER_KEY = `${P}other-key`;
const SOURCE = `${P}source`;
const VAULT_2_SOURCE = `${P}source-2`;
const NOW = new Date("2026-12-07T12:00:00Z");
const HOUR = 60 * 60 * 1000;

let db: Db;
let sessions: typeof import("./agent-session-service.js");
let auth: typeof import("./agent-session-auth.js");
let keys: typeof import("./managing-key-service.js");
let services: typeof import("./service-service.js");
let linkHooks: typeof import("../providers/hooks/service-link-hooks.js");
let providers: typeof import("../providers/index.js");
let errors: typeof import("./errors.js");

const person = (userId = USER, organizationId = ORG): PersonSessionCaller => ({
  userId,
  userEmail: `${userId}@x.test`,
  organizationId,
});

const withKey = (
  keyId: string,
  permissions: ("approve" | "manage")[],
  userId = USER,
): PersonSessionCaller => ({ ...person(userId), keyId, permissions });

const makeKey = async (
  name: string,
  permissions: ("approve" | "manage")[],
  expiresAt: Date | null = null,
  userId = USER,
) => {
  const { key } = await keys.createManagingKey({
    organizationId: ORG,
    userId,
    name,
    permissions,
    expiresAt,
    createdVia: "api",
  });
  return key.id;
};

/** The error code a call is refused with, or "ok". */
const codeOf = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
    return "ok";
  } catch (err) {
    if (err instanceof errors.ServiceError) return err.code;
    throw err;
  }
};

const start = (
  caller: SessionCaller = person(),
  input: Partial<import("./agent-session-service.js").StartSessionInput> = {},
) =>
  sessions.startAgentSession(
    caller,
    { vaultId: VAULT, services: [KEY_A], ...input },
    NOW,
  );

const reset = async () => {
  await db.auditLog.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.agentSession.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.requestLog.deleteMany({ where: { workspaceId: { in: VAULTS } } });
  await db.managingKey.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.policyRuleV2.deleteMany({ where: { workspaceId: { in: VAULTS } } });
  await db.vaultConnection.deleteMany({ where: { id: { startsWith: P } } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.appConnection.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  await db.user.deleteMany({ where: { id: { in: USERS } } });
};

describe.skipIf(!PROOF_URL)("agent sessions (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200 })),
    );
    ({ db } = await import("@onecli/db"));
    sessions = await import("./agent-session-service.js");
    auth = await import("./agent-session-auth.js");
    keys = await import("./managing-key-service.js");
    services = await import("./service-service.js");
    linkHooks = await import("../providers/hooks/service-link-hooks.js");
    providers = await import("../providers/index.js");
    errors = await import("./errors.js");
    await reset();
  });

  afterAll(async () => {
    linkHooks?.initServiceLinkHooks(null);
    providers?.initResourceHooks(null);
    if (db) await reset();
    vi.unstubAllGlobals();
    await db?.$disconnect();
  });

  beforeEach(async () => {
    linkHooks.initServiceLinkHooks(null);
    providers.initResourceHooks(null);
    await reset();
    const { vaultAccessProfileCreate } =
      await import("./access-profile-service.js");
    for (const id of USERS) {
      await db.user.create({
        data: { id, email: `${id}@x.test`, externalAuthId: id, name: id },
      });
    }
    for (const id of ORGS) {
      await db.organization.create({ data: { id, name: id, slug: id } });
    }
    for (const [organizationId, userId] of [
      [ORG, USER],
      [ORG, MATE],
      [OTHER_ORG, OTHER_USER],
    ] as const) {
      await db.organizationMember.create({
        data: {
          organizationId,
          userId,
          userEmail: `${userId}@x.test`,
          role: "owner",
        },
      });
    }
    for (const [id, organizationId, profile] of [
      [VAULT, ORG, true],
      [VAULT_2, ORG, true],
      [BARE_VAULT, ORG, false],
      [OTHER_VAULT, OTHER_ORG, true],
    ] as const) {
      await db.workspace.create({
        data: {
          id,
          name: id,
          slug: id,
          organizationId,
          ...(profile
            ? { accessProfile: vaultAccessProfileCreate(organizationId) }
            : {}),
        },
      });
    }
    const key = (
      id: string,
      owner:
        | { scope: "workspace"; workspaceId: string; organizationId: string }
        | { scope: "organization"; organizationId: string },
    ) =>
      db.secret.create({
        data: {
          id,
          name: id,
          type: "generic",
          encryptedValue: "stored-value-9d2c",
          hostPattern: `${id}.example.com`,
          ...owner,
        },
      });
    await key(KEY_A, {
      scope: "workspace",
      workspaceId: VAULT,
      organizationId: ORG,
    });
    await key(ORG_KEY, { scope: "organization", organizationId: ORG });
    await key(VAULT_2_KEY, {
      scope: "workspace",
      workspaceId: VAULT_2,
      organizationId: ORG,
    });
    await key(OTHER_KEY, {
      scope: "workspace",
      workspaceId: OTHER_VAULT,
      organizationId: OTHER_ORG,
    });
    await db.appConnection.create({
      data: {
        id: APP_A,
        provider: "attio",
        label: "Attio",
        credentials: "stored-value-9d2c",
        status: "connected",
        scope: "workspace",
        workspaceId: VAULT,
      },
    });
    for (const [id, workspaceId] of [
      [SOURCE, VAULT],
      [VAULT_2_SOURCE, VAULT_2],
    ] as const) {
      await db.vaultConnection.create({
        data: { id, workspaceId, provider: "bitwarden", status: "paired" },
      });
    }
    // The other organization's own session, there in every test.
    await sessions.startAgentSession(
      person(OTHER_USER, OTHER_ORG),
      { vaultId: OTHER_VAULT, services: "all", name: "theirs" },
      NOW,
    );
  });

  describe("starting", () => {
    it("makes a session with the chosen services and a token shown once", async () => {
      const { session, token } = await start(person(), {
        services: [KEY_A, APP_A],
        sourceIds: [],
        kind: "claude",
      });
      expect(token).toMatch(/^oc_agent_/);
      expect(session).toMatchObject({
        vaultId: VAULT,
        vault: { id: VAULT, name: VAULT },
        kind: "claude",
        status: "live",
        serviceCount: 2,
        startedBy: { via: "dashboard", person: USER, keyName: null },
      });
      expect(session.name).toMatch(/^claude-[0-9a-f]{4}$/);
      expect(session.services.map((s) => [s.id, s.kind])).toEqual(
        expect.arrayContaining([
          [KEY_A, "api_key"],
          [APP_A, "app"],
        ]),
      );
      // Only the id inside the token and its hash are stored.
      const row = await db.agentSession.findUniqueOrThrow({
        where: { id: session.id },
      });
      expect(token).toContain(row.tokenId);
      expect(row.secretHash).not.toContain(token);
      expect(JSON.stringify(session)).not.toContain(token);
      expect(JSON.stringify(session)).not.toContain(row.secretHash);
    });

    it("writes an audit row with ids and names, never the token or its hash", async () => {
      const { session, token } = await start();
      const row = await db.agentSession.findUniqueOrThrow({
        where: { id: session.id },
      });
      const audit = await db.auditLog.findMany({
        where: { organizationId: ORG, resource: "agent-session" },
      });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ action: "create", workspaceId: VAULT });
      const text = JSON.stringify(audit);
      expect(text).toContain(session.id);
      expect(text).not.toContain(token);
      expect(text).not.toContain(token.split("_").at(-1) ?? token);
      expect(text).not.toContain(row.secretHash);
    });

    it('"all" takes every service the vault has now, its own and the shared ones', async () => {
      linkHooks.initServiceLinkHooks({
        linkedServiceIds: async (_client, ask) =>
          ask.table === "secret" ? [ORG_KEY, OTHER_KEY, VAULT_2_KEY] : [],
      });
      const { session } = await start(person(), { services: "all" });
      // The hook named a key of another vault and of another organization:
      // neither is a shared service of this organization, so neither comes.
      expect(session.services.map((s) => s.id).sort()).toEqual(
        [APP_A, KEY_A, ORG_KEY].sort(),
      );
    });

    it("refuses any secret manager, and writes nothing", async () => {
      const before = await db.agentSession.count();
      for (const sourceIds of [[SOURCE], [VAULT_2_SOURCE], [`${P}nothing`]]) {
        const err = await start(person(), { sourceIds }).catch(
          (caught: unknown) => caught,
        );
        expect(err).toBeInstanceOf(errors.ServiceError);
        expect(err).toMatchObject({
          code: "UNPROCESSABLE",
          details: [
            {
              field: "sourceIds",
              issue: "source_not_listable",
              message:
                "Secret managers are no longer added to sessions. Point a key at an item instead.",
            },
          ],
        });
      }
      expect(await db.agentSession.count()).toBe(before);
    });

    it("refuses the whole start when one id is not a live service of that vault", async () => {
      const before = await db.agentSession.count();
      for (const id of [VAULT_2_KEY, OTHER_KEY, ORG_KEY, `${P}nothing`]) {
        expect(
          await codeOf(start(person(), { services: [KEY_A, id] })),
          id,
        ).toBe("NOT_FOUND");
      }
      await db.secret.update({
        where: { id: KEY_A },
        data: { deletedAt: NOW },
      });
      expect(await codeOf(start())).toBe("NOT_FOUND");
      expect(await db.agentSession.count()).toBe(before);
    });

    it("another organization's vault, by id or by name, is not found", async () => {
      expect(await codeOf(start(person(), { vaultId: OTHER_VAULT }))).toBe(
        "NOT_FOUND",
      );
      expect(
        await codeOf(
          start(person(), { vaultId: undefined, vaultName: OTHER_VAULT }),
        ),
      ).toBe("NOT_FOUND");
      const { session } = await start(person(), {
        vaultId: undefined,
        vaultName: VAULT.toUpperCase(),
      });
      expect(session.vaultId).toBe(VAULT);
    });

    it("refuses a vault with no access record: a session there would reach nothing", async () => {
      expect(
        await codeOf(start(person(), { vaultId: BARE_VAULT, services: [] })),
      ).toBe("CONFLICT");
    });

    it("runs for an hour when nothing is said, and keeps to 5 minutes and 90 days", async () => {
      const { session } = await start();
      expect(session.expiresAt).toEqual(new Date(NOW.getTime() + HOUR));
      const never = await start(person(), { end: { never: true }, name: "n" });
      expect(never.session.expiresAt).toBeNull();
      for (const end of [
        { in: 299 },
        { in: 90 * 24 * 3600 + 1 },
        { at: new Date(NOW.getTime() - HOUR) },
      ]) {
        expect(await codeOf(start(person(), { end }))).toBe("UNPROCESSABLE");
      }
      const edge = await start(person(), { end: { in: 300 }, name: "edge" });
      expect(edge.session.expiresAt).toEqual(new Date(NOW.getTime() + 300_000));
    });

    // A name is a label, not a handle: a session is found by its id.
    it("a name a live session on the vault has may be another's too", async () => {
      const first = await start(person(), { name: "boat" });
      const second = await start(person(), { name: "boat" });
      expect(second.session.name).toBe("boat");
      expect(second.session.id).not.toBe(first.session.id);
    });

    it("two starts cannot both pass the limit on live sessions", async () => {
      providers.initResourceHooks({
        ...providers.getResourceHooks(),
        beforeStartAgentSession: async (tx, organizationId, now) => {
          const live = await sessions.countLiveSessions(
            tx,
            organizationId,
            now,
          );
          if (live >= 1) {
            throw new errors.ServiceError("FORBIDDEN", "Limit reached.");
          }
          // Time for the other starts to count too. Without the
          // organization's start lock they would all see none and pass.
          await new Promise((resolve) => setTimeout(resolve, 150));
        },
      });
      const results = await Promise.all(
        ["a", "b", "c", "d"].map((name) => codeOf(start(person(), { name }))),
      );
      expect(results.filter((code) => code === "ok")).toHaveLength(1);
      expect(results.filter((code) => code === "FORBIDDEN")).toHaveLength(3);
      expect(
        await db.agentSession.count({ where: { organizationId: ORG } }),
      ).toBe(1);
    });
  });

  describe("a key", () => {
    it("starts a session that never runs past the key, and says so", async () => {
      const keyEnd = new Date(NOW.getTime() + 20 * 60 * 1000);
      const keyId = await makeKey("short", ["manage"], keyEnd);
      const caller = withKey(keyId, ["manage"]);
      const { session } = await start(caller);
      expect(session.expiresAt).toEqual(keyEnd);
      expect(session.startedBy).toMatchObject({
        via: "key",
        keyName: "short",
        yourKey: { id: keyId, live: true },
      });
      const never = await start(caller, { end: { never: true }, name: "n" });
      expect(never.session.expiresAt).toEqual(keyEnd);
      // Moving the end later is capped the same way, whoever asks.
      const moved = await sessions.changeAgentSession(
        person(),
        session.id,
        { end: { in: 24 * 3600 } },
        NOW,
      );
      expect(moved.expiresAt).toEqual(keyEnd);
      // Another person is never told the key's id.
      const seenByMate = await sessions.getAgentSession(
        person(MATE),
        session.id,
        NOW,
      );
      expect(seenByMate.startedBy).toMatchObject({
        keyName: "short",
        yourKey: null,
      });
    });

    it("changes and ends any session of the vaults its person can use", async () => {
      const keyId = await makeKey("one", ["manage"]);
      const otherKey = await makeKey("other", ["manage"]);
      const theirs = await start(withKey(otherKey, ["manage"]), {
        name: "theirs",
      });
      const byPerson = await start(person(), { name: "person" });
      const caller = withKey(keyId, ["manage"]);
      for (const id of [theirs.session.id, byPerson.session.id]) {
        expect(
          await codeOf(
            sessions.changeAgentSession(caller, id, { name: `x-${id}` }, NOW),
          ),
        ).toBe("ok");
        expect(await codeOf(sessions.endAgentSession(caller, id, NOW))).toBe(
          "ok",
        );
      }
    });

    it("that is revoked ends its live sessions in the same transaction", async () => {
      const keyId = await makeKey("revoked", ["manage"]);
      const mine = await start(withKey(keyId, ["manage"]), { name: "mine" });
      const byPerson = await start(person(), { name: "person" });
      const revoked = await db.$transaction((tx) =>
        keys.revokeManagingKey(ORG, USER, keyId, tx),
      );
      expect(revoked.endedSessionVaultIds).toEqual([VAULT]);
      const after = await sessions.getAgentSession(
        person(),
        mine.session.id,
        NOW,
      );
      expect(after.status).toBe("ended");
      expect(await auth.authenticateAgentSession(mine.token, NOW)).toBeNull();
      expect(
        (await sessions.getAgentSession(person(), byPerson.session.id, NOW))
          .status,
      ).toBe("live");
      // A revoke that rolls back ends nothing.
      const second = await makeKey("second", ["manage"]);
      const kept = await start(withKey(second, ["manage"]), { name: "kept" });
      await expect(
        db.$transaction(async (tx) => {
          await keys.revokeManagingKey(ORG, USER, second, tx);
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");
      expect(
        await auth.authenticateAgentSession(kept.token, NOW),
      ).not.toBeNull();
    });
  });

  describe("ended with something else (a key, a removal, an account)", () => {
    /** The rows that say why sessions stopped, oldest first. */
    const endRows = async () =>
      (
        await db.auditLog.findMany({
          where: { systemActor: "agent-session-end" },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            organizationId: true,
            workspaceId: true,
            userId: true,
            actorKind: true,
            action: true,
            resource: true,
            source: true,
            metadata: true,
          },
        })
      ).map((row) => ({
        ...row,
        metadata: row.metadata as Record<string, unknown>,
      }));

    it("a revoked key: each session it started has a row that names it, the key and the reason, and a revoke that rolls back leaves none", async () => {
      const keyId = await makeKey("named", ["manage"]);
      const one = await start(withKey(keyId, ["manage"]), { name: "one" });
      const two = await start(withKey(keyId, ["manage"]), { name: "two" });
      const onOther = await start(withKey(keyId, ["manage"]), {
        name: "three",
        vaultId: VAULT_2,
        services: [],
      });
      await start(person(), { name: "by-person" });

      await expect(
        db.$transaction(async (tx) => {
          await keys.revokeManagingKey(ORG, USER, keyId, tx);
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");
      expect(await endRows()).toEqual([]);

      const revoked = await db.$transaction((tx) =>
        keys.revokeManagingKey(ORG, USER, keyId, tx),
      );
      expect(revoked.endedSessionCount).toBe(3);
      const rows = await endRows();
      expect(rows.map((row) => row.metadata.sessionId).sort()).toEqual(
        [one, two, onOther].map((s) => s.session.id).sort(),
      );
      for (const row of rows) {
        expect(row).toMatchObject({
          organizationId: ORG,
          actorKind: "system",
          action: "delete",
          resource: "agent-session",
          source: "api",
        });
        expect(row.metadata).toMatchObject({
          by: "system",
          reason: "key_revoked",
          keyId,
        });
        // The row is on the session's own vault, and says its name.
        expect(row.workspaceId).toBe(row.metadata.vaultId);
        // Ids and names only.
        expect(Object.keys(row.metadata).sort()).toEqual(
          ["by", "keyId", "name", "reason", "sessionId", "vaultId"].sort(),
        );
      }
      expect(rows.map((row) => row.metadata.name).sort()).toEqual([
        "one",
        "three",
        "two",
      ]);
      const text = JSON.stringify(rows);
      for (const made of [one, two, onOther]) {
        expect(text).not.toContain(made.token);
      }
      // A second revoke ends nothing, and writes nothing.
      await expect(
        db.$transaction((tx) => keys.revokeManagingKey(ORG, USER, keyId, tx)),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await endRows()).toHaveLength(3);
    });

    it("a removal and a deleted account: each session has its row and its reason, in the organization it is in", async () => {
      const end = await import("./agent-session-end.js");
      const mine = await start(person(), { name: "mine" });
      const mates = await start(person(MATE), { name: "mates" });

      const vaults = await db.$transaction((tx) =>
        end.endSessionsOfUserInOrgInTx(tx, ORG, USER, NOW),
      );
      expect(vaults).toEqual([VAULT]);
      let rows = await endRows();
      expect(rows.map((row) => row.metadata)).toEqual([
        {
          sessionId: mine.session.id,
          name: "mine",
          vaultId: VAULT,
          by: "system",
          reason: "member_removed",
        },
      ]);
      // Again: nothing is live, so nothing is written.
      await db.$transaction((tx) =>
        end.endSessionsOfUserInOrgInTx(tx, ORG, USER, NOW),
      );
      expect(await endRows()).toHaveLength(1);

      await db.$transaction((tx) => end.endSessionsOfUserInTx(tx, MATE, NOW));
      rows = await endRows();
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({
        organizationId: ORG,
        workspaceId: VAULT,
        metadata: {
          sessionId: mates.session.id,
          name: "mates",
          reason: "account_deleted",
        },
      });
      // The row never names the person whose sessions ended as its actor.
      expect(rows[1]?.actorKind).toBe("system");
    });

    it("an organization with no active owner: the sessions are ended and each row is written, naming no person", async () => {
      const end = await import("./agent-session-end.js");
      const made = await start(person(), { name: "ownerless" });
      await db.organizationMember.updateMany({
        where: { organizationId: ORG, role: "owner" },
        data: { status: "suspended" },
      });
      const vaults = await db.$transaction((tx) =>
        end.endSessionsOfUserInOrgInTx(tx, ORG, USER, NOW),
      );
      expect(vaults).toEqual([VAULT]);
      expect(
        (
          await db.agentSession.findUniqueOrThrow({
            where: { id: made.session.id },
          })
        ).endedAt,
      ).toEqual(NOW);
      const rows = await endRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        organizationId: ORG,
        workspaceId: VAULT,
        actorKind: "system",
        userId: null,
        metadata: { sessionId: made.session.id, reason: "member_removed" },
      });
    });
  });

  describe("reading", () => {
    it("another organization's session is not found, and never listed", async () => {
      const theirs = await db.agentSession.findFirstOrThrow({
        where: { organizationId: OTHER_ORG },
      });
      const caller = person();
      expect(
        await codeOf(sessions.getAgentSession(caller, theirs.id, NOW)),
      ).toBe("NOT_FOUND");
      expect(
        await codeOf(
          sessions.changeAgentSession(caller, theirs.id, { name: "x" }, NOW),
        ),
      ).toBe("NOT_FOUND");
      expect(
        await codeOf(sessions.endAgentSession(caller, theirs.id, NOW)),
      ).toBe("NOT_FOUND");
      expect(
        await codeOf(
          sessions.addAgentSessionService(caller, theirs.id, KEY_A, NOW),
        ),
      ).toBe("NOT_FOUND");
      expect(
        await codeOf(
          sessions.removeAgentSessionService(caller, theirs.id, OTHER_KEY, NOW),
        ),
      ).toBe("NOT_FOUND");
      await start();
      const listed = await sessions.listAgentSessions(
        caller,
        {},
        {
          where: {},
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 50,
        },
        NOW,
      );
      expect(listed.map((s) => s.vaultId)).toEqual([VAULT]);
      expect(
        (await db.agentSession.findUniqueOrThrow({ where: { id: theirs.id } }))
          .endedAt,
      ).toBeNull();
    });

    it("lists by vault, by name and by status", async () => {
      const a = await start(person(), { name: "Alpha" });
      const b = await start(person(), {
        name: "beta",
        vaultId: VAULT_2,
        services: [],
      });
      const c = await start(person(), { name: "alpha-old", end: { in: 600 } });
      await sessions.endAgentSession(person(), a.session.id, NOW);
      const later = new Date(NOW.getTime() + HOUR / 2);
      const list = async (
        filters: Parameters<typeof sessions.listAgentSessions>[1],
      ) =>
        (
          await sessions.listAgentSessions(
            person(),
            filters,
            {
              where: {},
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 50,
            },
            later,
          )
        )
          .map((s) => `${s.name}:${s.status}`)
          .sort();
      expect(await list({})).toEqual([
        "Alpha:ended",
        "alpha-old:expired",
        "beta:live",
      ]);
      expect(await list({ vaultId: VAULT_2 })).toEqual(["beta:live"]);
      expect(await list({ q: "ALPHA" })).toEqual([
        "Alpha:ended",
        "alpha-old:expired",
      ]);
      expect(await list({ status: "live" })).toEqual(["beta:live"]);
      expect(await list({ status: "ended" })).toEqual([
        "Alpha:ended",
        "alpha-old:expired",
      ]);
      expect(b.session.id).not.toBe(c.session.id);
    });

    it("counts the requests each session sent, whatever was decided", async () => {
      const busy = await start(person(), { name: "busy" });
      await start(person(), { name: "quiet" });
      const elsewhere = await start(person(), {
        name: "elsewhere",
        vaultId: VAULT_2,
        services: [],
      });
      const theirs = await db.agentSession.findFirstOrThrow({
        where: { organizationId: OTHER_ORG },
      });
      /** A request as the gateway logs it. */
      const sent = (
        session: { id: string; vaultId: string },
        decision: string | null,
        extra: { createdAt?: Date; workspaceId?: string } = {},
      ) =>
        db.requestLog.create({
          data: {
            workspaceId: session.vaultId,
            agentSessionId: session.id,
            method: "GET",
            host: "api.example.com",
            path: "/",
            provider: "custom",
            status: decision === "blocked" ? 403 : 200,
            latencyMs: 12,
            injectionCount: 0,
            decision,
            ...extra,
          },
        });
      await sent(busy.session, "allowed");
      await sent(busy.session, "blocked");
      // A row from before decisions were written.
      await sent(busy.session, null);
      // A row stamped before the session's own time: its Activity tab lists
      // it, so it counts. No clock decides the number.
      await sent(busy.session, "allowed", {
        createdAt: new Date(Date.now() - 60 * 60_000),
      });
      // A row that names the session on another vault is not its own.
      await sent(busy.session, "allowed", { workspaceId: VAULT_2 });
      await sent(elsewhere.session, "allowed");
      await sent(theirs, "allowed");

      const listed = await sessions.listAgentSessions(
        person(),
        {},
        {
          where: {},
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 50,
        },
        NOW,
      );
      expect(listed.map((s) => [s.name, s.requestCount]).sort()).toEqual([
        ["busy", 4],
        ["elsewhere", 1],
        ["quiet", 0],
      ]);
      // One read of a session says the same as its row in the list.
      expect(
        (await sessions.getAgentSession(person(), busy.session.id, NOW))
          .requestCount,
      ).toBe(4);
      // A session that has just started has sent nothing.
      expect(
        (await start(person(), { name: "new" })).session.requestCount,
      ).toBe(0);
    });

    // A list is read every few seconds: a busy session's history is
    // counted only up to the cap, never in full.
    it("counts a busy session's requests up to the cap, and says so", async () => {
      const busy = await start(person(), { name: "busy" });
      const { REQUEST_COUNT_MAX } = sessions;
      await db.requestLog.createMany({
        data: Array.from({ length: REQUEST_COUNT_MAX + 5 }, () => ({
          workspaceId: busy.session.vaultId,
          agentSessionId: busy.session.id,
          method: "GET",
          host: "api.example.com",
          path: "/",
          provider: "custom",
          status: 200,
          latencyMs: 1,
          injectionCount: 0,
          decision: "allowed",
        })),
      });
      const read = await sessions.getAgentSession(
        person(),
        busy.session.id,
        NOW,
      );
      expect([read.requestCount, read.requestCountCapped]).toEqual([
        REQUEST_COUNT_MAX,
        true,
      ]);
      // The read itself stops one past the cap: it never counts the whole
      // history.
      const counted = await sessions.requestCountsOf(ORG, [busy.session.id]);
      expect(counted.get(busy.session.id)).toBe(REQUEST_COUNT_MAX + 1);
      const quiet = await start(person(), { name: "quiet" });
      expect(quiet.session.requestCountCapped).toBe(false);
    });

    // The count reads the sessions again in the caller's organization: a
    // session id from another one counts nothing, whatever its log holds.
    it("never counts another organization's session", async () => {
      const theirs = await start(person(OTHER_USER, OTHER_ORG), {
        vaultId: OTHER_VAULT,
        services: "all",
        name: "theirs-counted",
      });
      await db.requestLog.create({
        data: {
          workspaceId: OTHER_VAULT,
          agentSessionId: theirs.session.id,
          method: "GET",
          host: "api.example.com",
          path: "/",
          provider: "custom",
          status: 200,
          latencyMs: 1,
          injectionCount: 0,
          decision: "allowed",
        },
      });
      expect(
        await sessions.requestCountsOf(OTHER_ORG, [theirs.session.id]),
      ).toEqual(new Map([[theirs.session.id, 1]]));
      expect(await sessions.requestCountsOf(ORG, [theirs.session.id])).toEqual(
        new Map(),
      );
    });
  });

  describe("changing", () => {
    /** The audit rows of one session, by action. */
    const recorded = async (sessionId: string, action: string) =>
      db.auditLog.count({
        where: {
          organizationId: ORG,
          resource: "agent-session",
          action,
          metadata: { path: ["sessionId"], equals: sessionId },
        },
      });

    it("two ends that cross record one end, and a session that ran out is left as it is", async () => {
      const { session } = await start();
      await Promise.all([
        sessions.endAgentSession(person(), session.id, NOW),
        sessions.endAgentSession(person(), session.id, NOW),
      ]);
      expect(await recorded(session.id, "delete")).toBe(1);

      const ranOut = await start(person(), {
        name: "ran-out",
        end: { in: 3600 },
      });
      const later = new Date(NOW.getTime() + 2 * HOUR);
      await sessions.endAgentSession(person(), ranOut.session.id, later);
      expect(await recorded(ranOut.session.id, "delete")).toBe(0);
      const row = await db.agentSession.findUniqueOrThrow({
        where: { id: ranOut.session.id },
      });
      expect([row.endedAt, row.endedByUserId]).toEqual([null, null]);
      expect(
        (await sessions.getAgentSession(person(), ranOut.session.id, later))
          .status,
      ).toBe("expired");
    });

    it("adding a service the session has already records nothing more", async () => {
      const { session } = await start(person(), { services: [KEY_A] });
      const updates = () => recorded(session.id, "update");
      await sessions.addAgentSessionService(person(), session.id, APP_A, NOW);
      expect(await updates()).toBe(1);
      await sessions.addAgentSessionService(person(), session.id, APP_A, NOW);
      await sessions.addAgentSessionService(person(), session.id, KEY_A, NOW);
      expect(await updates()).toBe(1);
    });

    it("two removes that cross both answer, and record one", async () => {
      const { session } = await start(person(), {
        services: [KEY_A, APP_A],
      });
      const answers = await Promise.allSettled([
        sessions.removeAgentSessionService(person(), session.id, APP_A, NOW),
        sessions.removeAgentSessionService(person(), session.id, APP_A, NOW),
      ]);
      expect(answers.map((answer) => answer.status)).toEqual([
        "fulfilled",
        "fulfilled",
      ]);
      expect(await recorded(session.id, "update")).toBe(1);
      expect(
        (
          await sessions.getAgentSession(person(), session.id, NOW)
        ).services.map((s) => s.id),
      ).toEqual([KEY_A]);
    });

    it("renames and moves the end of a live session, and refuses one that is over", async () => {
      const { session } = await start(person(), { name: "one" });
      await start(person(), { name: "two" });
      // The name of another live session is no refusal.
      expect(
        await sessions.changeAgentSession(
          person(),
          session.id,
          { name: "two" },
          NOW,
        ),
      ).toMatchObject({ name: "two" });
      const changed = await sessions.changeAgentSession(
        person(),
        session.id,
        { name: "renamed", end: { never: true } },
        NOW,
      );
      expect(changed).toMatchObject({ name: "renamed", expiresAt: null });
      await sessions.endAgentSession(person(), session.id, NOW);
      // Ending twice is fine, and writes one audit row.
      await sessions.endAgentSession(person(), session.id, NOW);
      expect(
        await db.auditLog.count({
          where: {
            organizationId: ORG,
            resource: "agent-session",
            action: "delete",
          },
        }),
      ).toBe(1);
      expect(
        await codeOf(
          sessions.changeAgentSession(person(), session.id, { name: "x" }, NOW),
        ),
      ).toBe("CONFLICT");
      expect(
        await codeOf(
          sessions.addAgentSessionService(person(), session.id, APP_A, NOW),
        ),
      ).toBe("CONFLICT");
      // One that ran out is over too.
      const short = await start(person(), { name: "short", end: { in: 300 } });
      const later = new Date(NOW.getTime() + HOUR);
      expect(
        await codeOf(
          sessions.changeAgentSession(
            person(),
            short.session.id,
            { end: { in: 3600 } },
            later,
          ),
        ),
      ).toBe("CONFLICT");
    });

    it("adds and removes a service of its own vault only, never a secret manager", async () => {
      const { session } = await start();
      const ids = async () =>
        (await sessions.getAgentSession(person(), session.id, NOW)).services
          .map((s) => s.id)
          .sort();
      await sessions.addAgentSessionService(person(), session.id, APP_A, NOW);
      // Adding what it has already changes nothing.
      await sessions.addAgentSessionService(person(), session.id, APP_A, NOW);
      expect(await ids()).toEqual([APP_A, KEY_A].sort());
      for (const id of [
        SOURCE,
        VAULT_2_KEY,
        OTHER_KEY,
        VAULT_2_SOURCE,
        ORG_KEY,
      ]) {
        expect(
          await codeOf(
            sessions.addAgentSessionService(person(), session.id, id, NOW),
          ),
          id,
        ).toBe("NOT_FOUND");
      }
      await sessions.removeAgentSessionService(
        person(),
        session.id,
        KEY_A,
        NOW,
      );
      expect(await ids()).toEqual([APP_A]);
      // Taking away what it does not have changes nothing, and writes nothing.
      const audited = () =>
        db.auditLog.count({
          where: { organizationId: ORG, resource: "agent-session" },
        });
      const before = await audited();
      expect(
        await codeOf(
          sessions.removeAgentSessionService(person(), session.id, KEY_A, NOW),
        ),
      ).toBe("ok");
      expect(await audited()).toBe(before);
      // The last one may go: the session lives with an empty list.
      await sessions.removeAgentSessionService(
        person(),
        session.id,
        APP_A,
        NOW,
      );
      const empty = await sessions.getAgentSession(person(), session.id, NOW);
      expect(empty).toMatchObject({ status: "live", serviceCount: 0 });
    });

    it("a deleted service leaves every session, and is back in them when restored", async () => {
      const { session } = await start(person(), { services: [KEY_A, APP_A] });
      const count = async () =>
        (await sessions.getAgentSession(person(), session.id, NOW))
          .serviceCount;
      await db.secret.update({
        where: { id: KEY_A },
        data: { deletedAt: NOW },
      });
      expect(await count()).toBe(1);
      await db.secret.update({
        where: { id: KEY_A },
        data: { deletedAt: null },
      });
      expect(await count()).toBe(2);
    });

    it("a key moved to another vault leaves the old vault's sessions for good", async () => {
      const { session } = await start(person(), { services: [KEY_A, APP_A] });
      await services.moveService(person(), KEY_A, VAULT_2, undefined);
      const after = await sessions.getAgentSession(person(), session.id, NOW);
      expect(after.services.map((s) => s.id)).toEqual([APP_A]);
      expect(
        await db.agentSessionAccess.count({ where: { secretId: KEY_A } }),
      ).toBe(0);
    });

    it("a planted row for a service outside the vault gives the session nothing", async () => {
      // The database lets a session's row name any key, app or source: its
      // links to them carry no organization and no vault. The writers never
      // make such a row. If one is ever there, the read must not list it:
      // every row is held again to the vault's own services and the ones
      // shared with it. A row naming a secret manager, even the vault's
      // own (written before they left sessions), is never listed.
      const { session } = await start(person(), { services: [KEY_A] });
      const row = { organizationId: ORG, sessionId: session.id };
      await db.agentSessionAccess.createMany({
        data: [
          // Another organization's key.
          { ...row, secretId: OTHER_KEY },
          // Another vault's key, in the same organization.
          { ...row, secretId: VAULT_2_KEY },
          // The organization's key, shared with no vault.
          { ...row, secretId: ORG_KEY },
          // Another vault's source.
          { ...row, externalSourceId: VAULT_2_SOURCE },
          // The vault's own source, an old row.
          { ...row, externalSourceId: SOURCE },
        ],
      });
      // The control: the rows are stored.
      expect(
        await db.agentSessionAccess.count({ where: { sessionId: session.id } }),
      ).toBe(6);

      const read = await sessions.getAgentSession(person(), session.id, NOW);
      expect(read.services.map((s) => s.id)).toEqual([KEY_A]);
      expect(read.serviceCount).toBe(1);
      const [listed] = (
        await sessions.listAgentSessions(
          person(),
          { vaultId: VAULT },
          {
            where: {},
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 50,
          },
          NOW,
        )
      ).filter((s) => s.id === session.id);
      expect(listed?.serviceCount).toBe(1);

      // The list "sessions with this service" holds the same fence: the
      // real service finds the session, a planted one finds nothing.
      const withService = async (serviceId: string) =>
        (
          await sessions.listAgentSessions(
            person(),
            { serviceId },
            {
              where: {},
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 50,
            },
            NOW,
          )
        ).map((s) => s.id);
      expect(await withService(KEY_A)).toEqual([session.id]);
      for (const serviceId of [
        OTHER_KEY,
        VAULT_2_KEY,
        ORG_KEY,
        VAULT_2_SOURCE,
      ]) {
        expect(await withService(serviceId)).toEqual([]);
      }
    });
  });

  describe("listed by a service", () => {
    it("lists only the caller's sessions that were given it", async () => {
      const a = await start(person(), { name: "has-a", services: [KEY_A] });
      const b = await start(person(), {
        name: "has-app",
        services: [APP_A],
      });
      // An old row naming a secret manager: no list finds it by it.
      await db.agentSessionAccess.create({
        data: {
          organizationId: ORG,
          sessionId: b.session.id,
          externalSourceId: SOURCE,
        },
      });
      const over = await start(person(), { name: "over", services: [KEY_A] });
      await sessions.endAgentSession(person(), over.session.id, NOW);
      const names = async (
        caller: ReturnType<typeof person>,
        filters: Parameters<typeof sessions.listAgentSessions>[1],
      ) =>
        (
          await sessions.listAgentSessions(
            caller,
            filters,
            {
              where: {},
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 50,
            },
            NOW,
          )
        )
          .map((s) => s.name)
          .sort();
      expect(await names(person(), { serviceId: KEY_A })).toEqual([
        a.session.name,
        "over",
      ]);
      expect(
        await names(person(), { serviceId: KEY_A, status: "live" }),
      ).toEqual([a.session.name]);
      expect(await names(person(), { serviceId: APP_A })).toEqual([
        b.session.name,
      ]);
      expect(await names(person(), { serviceId: SOURCE })).toEqual([]);
      expect(
        await names(person(), { serviceId: KEY_A, vaultId: VAULT_2 }),
      ).toEqual([]);
      expect(await names(person(), { serviceId: KEY_A, q: "over" })).toEqual([
        "over",
      ]);
      // Another organization's service, which its own session does have,
      // and a made-up id: the same empty page.
      expect(await names(person(), { serviceId: OTHER_KEY })).toEqual([]);
      expect(await names(person(), { serviceId: "no-such-id" })).toEqual([]);
      // And the other organization never sees ours by our id.
      expect(
        await names(person(OTHER_USER, OTHER_ORG), { serviceId: KEY_A }),
      ).toEqual([]);
      expect(
        await names(person(OTHER_USER, OTHER_ORG), { serviceId: OTHER_KEY }),
      ).toEqual(["theirs"]);
    });
  });

  describe("a key that is turned off", () => {
    const plantKey = (id: string, organizationId: string, userId: string) =>
      db.managingKey.create({
        data: {
          id,
          organizationId,
          userId,
          secretHash: `${id}-hash`,
          name: id,
          permissions: ["manage"],
          createdVia: "migrated",
        },
      });
    const startedBy = async (keyId: string, name: string) => {
      const { session } = await start(person(), { name });
      await db.agentSession.update({
        where: { id: session.id },
        data: { startedVia: "key", startedByKeyId: keyId },
      });
      return session.id;
    };
    const endedAt = async (id: string) =>
      (await db.agentSession.findUniqueOrThrow({ where: { id } })).endedAt;

    it("ends the sessions it started, whoever turns it off: a departure and a demotion as a person's own revoke", async () => {
      const MINE = `${P}key-mine`;
      const MATES = `${P}key-mates`;
      await plantKey(MINE, ORG, USER);
      await plantKey(MATES, ORG, MATE);
      const mine = await startedBy(MINE, "by-my-key");
      const mates = await startedBy(MATES, "by-mates-key");
      const byHand = (await start(person(), { name: "by-hand" })).session.id;

      // A departure turns off every key the person holds here.
      const { revokeDepartingGrants } =
        await import("./departure-revocation.js");
      await revokeDepartingGrants(ORG, MATE);
      expect(await endedAt(mates)).not.toBeNull();
      // Not another person's key, and not a session no key started.
      expect(await endedAt(mine)).toBeNull();
      expect(await endedAt(byHand)).toBeNull();

      // A demotion turns off the person's old keys.
      const { revokeKeysForLostAccess } = await import("./team-service.js");
      await revokeKeysForLostAccess(
        ORG,
        USER,
        `${USER}@example.com`,
        "role_change",
        "all",
      );
      expect(await endedAt(mine)).not.toBeNull();
      expect(await endedAt(byHand)).toBeNull();
      expect(
        await db.managingKey.count({
          where: { id: { in: [MINE, MATES] }, revokedAt: null },
        }),
      ).toBe(0);
    });

    it("never ends a session of another organization, even one that names the key", async () => {
      const KEY = `${P}key-cross`;
      await plantKey(KEY, ORG, USER);
      const theirs = await sessions.startAgentSession(
        person(OTHER_USER, OTHER_ORG),
        { vaultId: OTHER_VAULT, services: [OTHER_KEY], name: "theirs-by-key" },
        NOW,
      );
      // A row that should not exist: the other organization's session
      // naming this organization's key.
      await db.agentSession.update({
        where: { id: theirs.session.id },
        data: { startedByKeyId: KEY },
      });
      const end = await import("./agent-session-end.js");
      const off = await db.$transaction((tx) =>
        end.turnOffKeysInTx(tx, { id: KEY }, NOW),
      );
      expect(off).toEqual({
        count: 1,
        endedSessionVaultIds: [],
        endedSessionCount: 0,
      });
      expect(await endedAt(theirs.session.id)).toBeNull();
    });
  });

  describe("what a page of the list costs", () => {
    const page: Parameters<typeof sessions.listAgentSessions>[2] = {
      where: {},
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 50,
    };

    /** Counts the reads of service rows while `run` runs. */
    const serviceRowReads = async (run: () => Promise<unknown>) => {
      const model = db.agentSessionAccess;
      const read = model.findMany;
      let reads = 0;
      const counted: typeof read = (...args) => {
        reads += 1;
        return Reflect.apply(read, model, args);
      };
      Reflect.set(model, "findMany", counted);
      try {
        await run();
      } finally {
        Reflect.set(model, "findMany", read);
      }
      return reads;
    };

    /** The sessions each read of service rows names, while `run` runs. */
    const readSessions = async (run: () => Promise<unknown>) => {
      const model = db.agentSessionAccess;
      const read = model.findMany;
      const named: string[][] = [];
      Reflect.set(model, "findMany", (...args: unknown[]) => {
        const [{ where }] = args as [
          { where: { sessionId: { in: string[] } } },
        ];
        named.push([...where.sessionId.in].sort());
        return Reflect.apply(read, model, args);
      });
      try {
        await run();
      } finally {
        Reflect.set(model, "findMany", read);
      }
      return named;
    };

    /** The build's access check, with each question to it counted. */
    const countedAccessCheck = async () => {
      const access = await import("../providers/access-check.js");
      const real = access.getAccessCheck();
      const asked = { roleOf: 0, canUseVault: 0 };
      access.initAccessCheck({
        ...real,
        roleOf: (...args) => {
          asked.roleOf += 1;
          return real.roleOf(...args);
        },
        canUseVault: (...args) => {
          asked.canUseVault += 1;
          return real.canUseVault(...args);
        },
      });
      return { asked, restore: () => access.initAccessCheck(real) };
    };

    it("reads the services once a vault, asks the link hook once for all the vaults, and reads who can use them once a starter", async () => {
      const asks = { oneVault: 0, manyVaults: 0 };
      linkHooks.initServiceLinkHooks({
        linkedServiceIds: async (_client, ask) => {
          asks.oneVault += 1;
          return ask.table === "secret" && ask.vaultId === VAULT
            ? [ORG_KEY]
            : [];
        },
        linkedServiceIdsOfVaults: async (_client, ask) => {
          asks.manyVaults += 1;
          return new Map(
            ask.vaultIds.map((vaultId) => [
              vaultId,
              {
                secretIds: vaultId === VAULT ? [ORG_KEY] : [],
                connectionIds: [],
              },
            ]),
          );
        },
      });
      // Six sessions on two vaults, one person: with one, two and three
      // services, the shared key among them.
      const given: [string, string, string[]][] = [
        ["a1", VAULT, [KEY_A]],
        ["a2", VAULT, [KEY_A, APP_A]],
        ["a3", VAULT, [KEY_A, APP_A, ORG_KEY]],
        ["b1", VAULT_2, [VAULT_2_KEY]],
        ["b2", VAULT_2, [VAULT_2_KEY]],
        ["b3", VAULT_2, [VAULT_2_KEY]],
      ];
      for (const [name, vaultId, ids] of given) {
        await start(person(), { name, vaultId, services: ids });
      }
      asks.oneVault = 0;
      asks.manyVaults = 0;
      const { asked, restore } = await countedAccessCheck();
      try {
        let listed: Awaited<ReturnType<typeof sessions.listAgentSessions>> = [];
        // A list names each session's services, so it reads their rows:
        // one read a vault, each over that vault's sessions alone. One
        // read over every vault joins six tables a vault, and the
        // database then takes longer to plan the read than to run it.
        const counted = await readSessions(async () => {
          listed = await sessions.listAgentSessions(person(), {}, page, NOW);
        });
        const idsOn = (vaultId: string) =>
          listed
            .filter((row) => row.vaultId === vaultId)
            .map((row) => row.id)
            .sort();
        expect(counted.sort()).toEqual([idsOn(VAULT), idsOn(VAULT_2)].sort());
        // One ask for both vaults, and none a vault at a time.
        expect(asks).toEqual({ oneVault: 0, manyVaults: 1 });
        // Whether each works: the one starter's standing is read once for
        // the page (the other read is the caller's own, for what they
        // may see), and no vault is asked about on its own.
        expect(asked).toEqual({ roleOf: 2, canUseVault: 0 });

        const mine = listed.filter((row) =>
          given.some(([name]) => name === row.name),
        );
        expect(
          mine.map((row) => [row.name, row.serviceCount, row.status]).sort(),
        ).toEqual(
          given.map(([name, , ids]) => [name, ids.length, "live"]).sort(),
        );
        // A row is told what one session's own read is told, which reads
        // its rows once.
        for (const row of mine) {
          let one: Awaited<ReturnType<typeof sessions.getAgentSession>>;
          expect(
            await serviceRowReads(async () => {
              one = await sessions.getAgentSession(person(), row.id, NOW);
              expect(one.services).toEqual(row.services);
              expect(one.serviceCount).toBe(row.serviceCount);
            }),
          ).toBe(1);
        }
      } finally {
        restore();
      }
    });

    it("a session's own services list reads the keys it was given, not the vault's", async () => {
      // Thirty more keys in the vault, none of them the session's.
      await db.secret.createMany({
        data: Array.from({ length: 30 }, (_, n) => ({
          id: `${P}crowd-${n}`,
          name: `crowd ${n}`,
          type: "generic",
          encryptedValue: "stored-value-9d2c",
          hostPattern: `crowd-${n}.example.com`,
          scope: "workspace",
          workspaceId: VAULT,
          organizationId: ORG,
        })),
      });
      const { session, token } = await start(person(), {
        services: [KEY_A, APP_A],
      });
      const principal = await auth.authenticateAgentSession(token, NOW);
      if (!principal) throw new Error("the token did not check out");
      const self = await import("./agent-session-self-service.js");

      // Every key row the call reads, counted where it is read.
      const model = db.secret;
      const read = model.findMany;
      let keysRead = 0;
      const counted: typeof read = (...args) => {
        const rows = Reflect.apply(read, model, args);
        void Promise.resolve(rows).then((found: unknown) => {
          if (Array.isArray(found)) keysRead += found.length;
        });
        return rows;
      };
      Reflect.set(model, "findMany", counted);
      let listed: Awaited<ReturnType<typeof self.listAgentSessionServices>>;
      try {
        listed = await self.listAgentSessionServices(principal, {
          after: null,
          take: 50,
        });
      } finally {
        Reflect.set(model, "findMany", read);
      }
      expect(listed.map((service) => service.id).sort()).toEqual(
        [APP_A, KEY_A].sort(),
      );
      // One key row for the one key it has, with thirty-one in the vault.
      expect(keysRead).toBe(1);
      // The same two, in the same order, as its own page shows.
      const own = await sessions.getAgentSession(person(), session.id, NOW);
      expect(own.services.map((service) => service.id).sort()).toEqual(
        listed.map((service) => service.id).sort(),
      );
      // Paging holds: one at a time, newest first, no repeat.
      const first = await self.listAgentSessionServices(principal, {
        after: null,
        take: 1,
      });
      const last = first[0];
      if (!last) throw new Error("nothing listed");
      const second = await self.listAgentSessionServices(principal, {
        after: { createdAt: last.createdAt, id: last.id },
        take: 1,
      });
      expect([...first, ...second].map((service) => service.id)).toEqual(
        listed.map((service) => service.id),
      );
    });

    it("the service filter costs the same reads whatever the number of vaults", async () => {
      const asks = { oneVault: 0, manyVaults: 0 };
      linkHooks.initServiceLinkHooks({
        linkedServiceIds: async (_client, ask) => {
          asks.oneVault += 1;
          return ask.table === "secret" ? [ORG_KEY] : [];
        },
        linkedServiceIdsOfVaults: async (_client, ask) => {
          asks.manyVaults += 1;
          return new Map(
            ask.vaultIds.map((vaultId) => [
              vaultId,
              { secretIds: [ORG_KEY], connectionIds: [] },
            ]),
          );
        },
      });
      await start(person(), { name: "shared-a", services: [ORG_KEY] });
      await start(person(), {
        name: "shared-b",
        vaultId: VAULT_2,
        services: [ORG_KEY],
      });
      await start(person(), { name: "own-a", services: [KEY_A] });
      asks.oneVault = 0;
      asks.manyVaults = 0;
      const names = async (serviceId: string) =>
        (await sessions.listAgentSessions(person(), { serviceId }, page, NOW))
          .map((row) => row.name)
          .sort();
      // A shared key: both vaults' sessions, with two asks of the hook in
      // all (the filter's and the page's), none a vault at a time.
      expect(await names(ORG_KEY)).toEqual(["shared-a", "shared-b"]);
      expect(asks).toEqual({ oneVault: 0, manyVaults: 2 });
      // A vault's own key: its vault alone, and the filter asks nothing.
      asks.manyVaults = 0;
      expect(await names(KEY_A)).toEqual(["own-a"]);
      expect(asks).toEqual({ oneVault: 0, manyVaults: 1 });
    });
  });

  describe("the token", () => {
    it("checks out while the session is live, and for nothing else", async () => {
      const { session, token } = await start();
      expect(await auth.authenticateAgentSession(token, NOW)).toEqual({
        sessionId: session.id,
        tokenId: expect.any(String),
        organizationId: ORG,
        vaultId: VAULT,
        expiresAt: session.expiresAt,
      });
      const wrong = `${token.slice(0, -4)}${token.endsWith("aaaa") ? "bbbb" : "aaaa"}`;
      expect(await auth.authenticateAgentSession(wrong, NOW)).toBeNull();
      expect(await auth.authenticateAgentSession("oc_key_x_y", NOW)).toBeNull();
      // Run out.
      expect(
        await auth.authenticateAgentSession(
          token,
          new Date(NOW.getTime() + HOUR),
        ),
      ).toBeNull();
      // Ended.
      await sessions.endAgentSession(person(), session.id, NOW);
      expect(await auth.authenticateAgentSession(token, NOW)).toBeNull();
    });

    it("stops while its starter is suspended, and works again when they are restored", async () => {
      const { token } = await start(person(MATE));
      const member = { organizationId: ORG, userId: MATE };
      await db.organizationMember.updateMany({
        where: member,
        data: { status: "suspended" },
      });
      expect(await auth.authenticateAgentSession(token, NOW)).toBeNull();
      await db.organizationMember.updateMany({
        where: member,
        data: { status: "active" },
      });
      expect(await auth.authenticateAgentSession(token, NOW)).not.toBeNull();
      // Gone from the organization: stopped.
      await db.organizationMember.deleteMany({ where: member });
      expect(await auth.authenticateAgentSession(token, NOW)).toBeNull();
    });

    it("finds nothing once its starter's account is gone, or its vault lost its access record", async () => {
      const { session, token } = await start();
      await db.agentSession.update({
        where: { id: session.id },
        data: { startedByUserId: null },
      });
      expect(await auth.authenticateAgentSession(token, NOW)).toBeNull();
      const second = await start(person(), { name: "second" });
      await db.accessProfileVault.deleteMany({ where: { vaultId: VAULT } });
      expect(await auth.authenticateAgentSession(second.token, NOW)).toBeNull();
    });
  });

  describe("what started it can use the vault (starterMayUseVault)", () => {
    const identity = (
      id: string,
      owner: { vaultId: string } | { userId: string },
      more: { disabledAt?: Date; deletedAt?: Date } = {},
      organizationId = ORG,
    ) =>
      db.identity.create({
        data: { id: `${P}${id}`, organizationId, name: id, ...owner, ...more },
        select: { id: true },
      });

    /** A live session on VAULT, with its starter set as the row would be. */
    const startedBy = async (
      name: string,
      starter: { identityId: string } | { userId: string | null },
    ) => {
      const { session } = await start(person(), { name });
      await db.agentSession.update({
        where: { id: session.id },
        data:
          "identityId" in starter
            ? {
                startedVia: "identity",
                startedByUserId: null,
                startedByIdentityId: starter.identityId,
              }
            : { startedByUserId: starter.userId },
      });
      return session.id;
    };

    const standingSelect = {
      id: true,
      name: true,
      organizationId: true,
      vaultId: true,
      expiresAt: true,
      endedAt: true,
      startedByUserId: true,
      startedByIdentityId: true,
    } as const;

    it("answers the same for one session and for a page, for every kind of starter", async () => {
      await db.organizationMember.updateMany({
        where: { organizationId: ORG, userId: MATE },
        data: { status: "suspended" },
      });
      const expected: Record<string, boolean> = {
        "a person who can use the vault": true,
        "a person who is suspended": false,
        "nobody: the account is gone": false,
        "the vault's identity": true,
        "the vault's identity, paused": false,
        "the vault's identity, deleted": false,
        "another vault's identity": false,
        "another organization's identity": false,
        "a computer whose person can use the vault": true,
        "a computer whose person is suspended": false,
        "a computer, paused": false,
        "a computer, deleted": false,
      };
      const starters: Record<
        string,
        { identityId: string } | { userId: string | null }
      > = {
        "a person who can use the vault": { userId: USER },
        "a person who is suspended": { userId: MATE },
        "nobody: the account is gone": { userId: null },
        "the vault's identity": {
          identityId: (await identity("own", { vaultId: VAULT })).id,
        },
        "the vault's identity, paused": {
          identityId: (
            await identity("paused", { vaultId: VAULT }, { disabledAt: NOW })
          ).id,
        },
        "the vault's identity, deleted": {
          identityId: (
            await identity("deleted", { vaultId: VAULT }, { deletedAt: NOW })
          ).id,
        },
        "another vault's identity": {
          identityId: (await identity("elsewhere", { vaultId: VAULT_2 })).id,
        },
        "another organization's identity": {
          identityId: (
            await identity("far", { vaultId: OTHER_VAULT }, {}, OTHER_ORG)
          ).id,
        },
        "a computer whose person can use the vault": {
          identityId: (await identity("laptop", { userId: USER })).id,
        },
        "a computer whose person is suspended": {
          identityId: (await identity("mates", { userId: MATE })).id,
        },
        "a computer, paused": {
          identityId: (
            await identity("laptop-2", { userId: USER }, { disabledAt: NOW })
          ).id,
        },
        "a computer, deleted": {
          identityId: (
            await identity("laptop-3", { userId: USER }, { deletedAt: NOW })
          ).id,
        },
      };
      for (const [name, starter] of Object.entries(starters)) {
        await startedBy(name, starter);
      }
      const rows = await db.agentSession.findMany({
        where: { organizationId: ORG, vaultId: VAULT },
        select: standingSelect,
      });
      expect(rows).toHaveLength(Object.keys(expected).length);

      const one: Record<string, boolean> = {};
      for (const row of rows) {
        one[row.name] = await auth.agentSessionWorks(row, NOW);
      }
      const stopped = await auth.agentSessionsNotWorking(ORG, rows, NOW);
      const page = Object.fromEntries(
        rows.map((row) => [row.name, !stopped.has(row.id)]),
      );
      expect(one).toEqual(expected);
      expect(page).toEqual(expected);
      // And as a person reads the list.
      const listed = await sessions.listAgentSessions(
        person(),
        { vaultId: VAULT },
        {
          where: {},
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 50,
        },
        NOW,
      );
      expect(
        Object.fromEntries(
          listed.map((row) => [row.name, row.status === "live"]),
        ),
      ).toEqual(expected);
    });

    it("a vault with no access record works for nobody, an identity included", async () => {
      const own = await identity("bare", { vaultId: BARE_VAULT });
      const row = {
        id: "planted",
        organizationId: ORG,
        vaultId: BARE_VAULT,
        expiresAt: null,
        endedAt: null,
        startedByUserId: null,
        startedByIdentityId: own.id,
      };
      expect(await auth.starterMayUseVault(row)).toBe(true);
      expect(await auth.agentSessionWorks(row, NOW)).toBe(false);
      expect(
        (await auth.agentSessionsNotWorking(ORG, [row], NOW)).has("planted"),
      ).toBe(true);
    });
  });
});
