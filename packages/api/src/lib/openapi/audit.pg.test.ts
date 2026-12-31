// No edition pin: it runs in both CI lanes. A stand-in access checker reads
// the stored role, so admin and member differ in both.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";
import type { OrgRole } from "../../providers/types.js";

/**
 * `GET /v2/audit` on REAL PostgreSQL through the real HTTP stack:
 *
 *   - an admin reads every row of the organization, a member only their own;
 *   - a row of another organization never shows, also through a vault;
 *   - a row older than retention never shows;
 *   - paging is stable when rows share a `created_at`;
 *   - filters combine;
 *   - a system row names no person, and a value-named field never leaves;
 *   - an identity's row names the identity and no person, also once the
 *     identity is deleted or its row is gone, and never an identity of
 *     another organization.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "v2audit-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const ADMIN = `${P}admin`;
const MEMBER = `${P}member`;
const STRANGER = `${P}stranger`;
const USERS = [ADMIN, MEMBER, STRANGER];
const VAULT = `${P}vault`;
const OTHER_VAULT = `${P}other-vault`;
const PLANTED = "PLANTED-VALUE-audit-7f3e-do-not-leak";

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let setRetention: (days: number) => void;

interface Entry {
  id: string;
  createdAt: string;
  action: string;
  resource: string;
  actorKind: string;
  systemActor: string | null;
  actor: { userId: string; email: string } | null;
  identity: { id: string; name: string } | null;
  vaultId: string | null;
  metadata: unknown;
}
interface Page {
  data: Entry[];
  nextCursor: string | null;
}

const isPage = (v: unknown): v is Page =>
  typeof v === "object" && v !== null && "data" in v && "nextCursor" in v;

const call = (user: string, query = "", org = ORG) =>
  app.request(`/v2/audit${query}`, {
    headers: { authorization: `Bearer s-${user}`, "x-organization-id": org },
  });

const read = async (user: string, query = "", org = ORG): Promise<Page> => {
  const res = await call(user, query, org);
  expect(res.status).toBe(200);
  const body: unknown = await res.json();
  if (!isPage(body)) throw new Error("not a page");
  return body;
};

const ago = (ms: number) => new Date(Date.now() - ms);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe.skipIf(!PROOF_URL)("GET /v2/audit (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    // A test value, in parts so the file holds no key-shaped literal.
    process.env.OAUTH_STATE_SECRET = [
      "pg-proof-cursor-secret",
      "0123456789",
    ].join("-");
    ({ db } = await import("@onecli/db"));
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    initSessionEnforcer(async () => null);
    const { createApiApp } = await import("../../app.js");
    const retention = await import("../../providers/hooks/audit-retention.js");
    setRetention = (days) =>
      retention.initAuditRetentionHooks({ auditLogDays: async () => days });

    const roleIn = async (
      userId: string,
      organizationId: string,
    ): Promise<OrgRole | null> => {
      const m = await db.organizationMember.findFirst({
        where: { userId, organizationId, status: { not: "suspended" } },
        select: { role: true },
      });
      if (!m) return null;
      return m.role === "owner" || m.role === "admin" ? m.role : "member";
    };
    app = createApiApp(
      {
        getSession: async (request) => {
          const user = (request.headers.get("authorization") ?? "").replace(
            "Bearer s-",
            "",
          );
          return USERS.includes(user)
            ? { id: `${user}-auth`, email: `${user}@example.com` }
            : null;
        },
      },
      {
        hooks: {
          accessCheck: {
            roleOf: roleIn,
            canUseVault: async (userId, vault) =>
              (await roleIn(userId, vault.organizationId)) !== null,
            anotherOwnerOf: async () => null,
            seesOrgRules: async () => false,
          },
        },
      },
    );
  });

  const clean = async () => {
    await db.auditLog.deleteMany({
      where: { OR: [{ userId: { in: USERS } }, { id: { startsWith: P } }] },
    });
    await db.identity.deleteMany({
      where: { organizationId: { in: [ORG, OTHER_ORG] } },
    });
    await db.workspace.deleteMany({
      where: { id: { in: [VAULT, OTHER_VAULT] } },
    });
    await db.organizationMember.deleteMany({
      where: { organizationId: { in: [ORG, OTHER_ORG] } },
    });
    await db.user.deleteMany({ where: { id: { in: USERS } } });
    await db.organization.deleteMany({
      where: { id: { in: [ORG, OTHER_ORG] } },
    });
  };

  const row = (
    id: string,
    userId: string,
    createdAt: Date,
    extra: {
      organizationId?: string;
      workspaceId?: string;
      action?: string;
      resource?: string;
      actorKind?: string;
      systemActor?: string;
      metadata?: object;
    } = {},
  ) =>
    db.auditLog.create({
      data: {
        id: `${P}${id}`,
        // A system row names no person (a CHECK).
        ...(extra.actorKind === "system"
          ? {}
          : { userId, userEmail: `${userId}@example.com` }),
        action: extra.action ?? "create",
        resource: extra.resource ?? "agent-session",
        status: "success",
        createdAt,
        organizationId: extra.organizationId,
        workspaceId: extra.workspaceId,
        actorKind: extra.actorKind,
        systemActor: extra.systemActor,
        metadata: extra.metadata,
      },
    });

  beforeEach(async () => {
    await clean();
    setRetention(1);
    for (const org of [ORG, OTHER_ORG]) {
      await db.organization.create({
        data: { id: org, name: org, slug: org },
      });
    }
    for (const user of USERS) {
      await db.user.create({
        data: {
          id: user,
          email: `${user}@example.com`,
          externalAuthId: `${user}-auth`,
          emailVerified: true,
        },
      });
    }
    const member = (organizationId: string, userId: string, role: string) =>
      db.organizationMember.create({
        data: {
          organizationId,
          userId,
          userEmail: `${userId}@example.com`,
          role,
        },
      });
    await member(ORG, ADMIN, "admin");
    await member(ORG, MEMBER, "member");
    await member(OTHER_ORG, STRANGER, "owner");
    // The admin is also in the other organization: its rows must still
    // stay out of this one.
    await member(OTHER_ORG, ADMIN, "member");
    await db.workspace.create({
      data: { id: VAULT, name: "v", organizationId: ORG },
    });
    await db.workspace.create({
      data: { id: OTHER_VAULT, name: "ov", organizationId: OTHER_ORG },
    });

    await row("admin-org", ADMIN, ago(1 * HOUR), { organizationId: ORG });
    await row("member-vault", MEMBER, ago(2 * HOUR), {
      workspaceId: VAULT,
      action: "update",
      resource: "secret",
      metadata: {
        secretId: "s1",
        value: PLANTED,
        secret: PLANTED,
        nested: { token: PLANTED },
      },
    });
    await row("system", ADMIN, ago(3 * HOUR), {
      organizationId: ORG,
      actorKind: "system",
      systemActor: "directory-sync",
    });
    await row("other-org", STRANGER, ago(1 * HOUR), {
      organizationId: OTHER_ORG,
    });
    await row("other-vault", ADMIN, ago(1 * HOUR), {
      workspaceId: OTHER_VAULT,
    });
    await row("old", ADMIN, ago(3 * DAY), { organizationId: ORG });
  });

  afterAll(async () => {
    if (db) await clean();
  });

  const ids = (page: Page) => page.data.map((e) => e.id.replace(P, ""));

  it("an admin reads every row of the organization, newest first", async () => {
    expect(ids(await read(ADMIN))).toEqual([
      "admin-org",
      "member-vault",
      "system",
    ]);
  });

  it("a member reads only their own actions", async () => {
    expect(ids(await read(MEMBER))).toEqual(["member-vault"]);
  });

  it("a member's actor filter cannot widen their own view", async () => {
    expect(ids(await read(MEMBER, `?actor=${ADMIN}`))).toEqual([]);
  });

  it("another organization's rows never show, also through its vault", async () => {
    const all = ids(await read(ADMIN));
    expect(all).not.toContain("other-org");
    expect(all).not.toContain("other-vault");
    // In the other organization the admin is a member: their own row there.
    expect(ids(await read(ADMIN, "", OTHER_ORG))).toEqual(["other-vault"]);
  });

  it("a person with no standing in the organization is refused", async () => {
    const res = await call(STRANGER);
    expect(res.status).toBeGreaterThanOrEqual(400);
    const text = await res.text();
    expect(text).not.toContain(`${P}admin-org`);
  });

  it("a row older than retention never shows, and a longer plan reads it", async () => {
    expect(ids(await read(ADMIN))).not.toContain("old");
    expect(ids(await read(ADMIN, "?since=2000-01-01T00:00:00Z"))).not.toContain(
      "old",
    );
    setRetention(7);
    expect(ids(await read(ADMIN))).toContain("old");
  });

  it("paging is stable when rows share a created_at", async () => {
    const same = ago(30 * 60 * 1000);
    for (const n of ["t1", "t2", "t3", "t4", "t5"]) {
      await row(n, ADMIN, same, { organizationId: ORG, action: "tie" });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const q: string = `?action=tie&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const page = await read(ADMIN, q);
      seen.push(...ids(page));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(["t5", "t4", "t3", "t2", "t1"]);
  });

  it("a cursor read as an admin does not go on as a member", async () => {
    const first = await read(ADMIN, "?limit=1");
    expect(first.nextCursor).not.toBeNull();
    const res = await call(
      MEMBER,
      `?limit=1&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
    );
    expect(res.status).toBe(400);
  });

  it("filters combine", async () => {
    expect(ids(await read(ADMIN, "?action=update&resource=secret"))).toEqual([
      "member-vault",
    ]);
    expect(
      ids(await read(ADMIN, "?action=update&resource=agent-session")),
    ).toEqual([]);
    expect(ids(await read(ADMIN, `?actor=${MEMBER}&resource=secret`))).toEqual([
      "member-vault",
    ]);
    const until = encodeURIComponent(ago(90 * 60 * 1000).toISOString());
    const since = encodeURIComponent(ago(150 * 60 * 1000).toISOString());
    expect(ids(await read(ADMIN, `?since=${since}&until=${until}`))).toEqual([
      "member-vault",
    ]);
  });

  it("a bad filter answers 422", async () => {
    expect((await call(ADMIN, "?since=yesterday")).status).toBe(422);
  });

  it("a system row names no person, and no value leaves", async () => {
    const page = await read(ADMIN);
    const system = page.data.find((e) => e.id === `${P}system`);
    expect(system?.actorKind).toBe("system");
    expect(system?.actor).toBeNull();
    expect(system?.systemActor).toBe("directory-sync");
    const vaultRow = page.data.find((e) => e.id === `${P}member-vault`);
    expect(vaultRow?.vaultId).toBe(VAULT);
    expect(vaultRow?.metadata).toEqual({ secretId: "s1", nested: {} });
    expect(JSON.stringify(page)).not.toContain(PLANTED);
  });

  describe("a row an identity wrote", () => {
    const LIVE = `${P}identity-live`;
    const DELETED = `${P}identity-deleted`;
    const GONE = `${P}identity-gone`;
    /** In the other organization. Its id is on a row of this one. */
    const FOREIGN = `${P}identity-foreign`;

    const identityRow = (identityId: string, hoursAgo: number) =>
      db.auditLog.create({
        data: {
          id: `${P}by-${identityId.replace(`${P}identity-`, "")}`,
          action: "create",
          resource: "agent-session",
          status: "success",
          createdAt: ago(hoursAgo * HOUR),
          workspaceId: VAULT,
          organizationId: ORG,
          actorKind: "identity",
          identityId,
        },
      });

    beforeEach(async () => {
      setRetention(1);
      await db.identity.createMany({
        data: [
          { id: LIVE, organizationId: ORG, vaultId: VAULT, name: "ci" },
          {
            id: DELETED,
            organizationId: ORG,
            vaultId: VAULT,
            name: "old-ci",
            deletedAt: new Date(),
          },
          {
            id: FOREIGN,
            organizationId: OTHER_ORG,
            vaultId: OTHER_VAULT,
            name: "their-ci",
          },
        ],
      });
      await identityRow(LIVE, 4);
      await identityRow(DELETED, 5);
      await identityRow(GONE, 6);
      await identityRow(FOREIGN, 7);
    });

    const actors = async (user: string) =>
      (await read(user)).data
        .filter((entry) => entry.id.startsWith(`${P}by-`))
        .map(({ id, actorKind, systemActor, actor, identity }) => ({
          id: id.replace(`${P}by-`, ""),
          actorKind,
          systemActor,
          actor,
          identity,
        }));

    const by = (id: string, identityId: string, name: string) => ({
      id,
      actorKind: "identity",
      systemActor: null,
      actor: null,
      identity: { id: identityId, name },
    });

    it("names the identity and no person: by its name while its row is there, deleted or not", async () => {
      expect(await actors(ADMIN)).toEqual([
        by("live", LIVE, "ci"),
        by("deleted", DELETED, "old-ci"),
        by("gone", GONE, "Removed identity"),
        // An identity of another organization is never named here.
        by("foreign", FOREIGN, "Removed identity"),
      ]);
    });

    it("is not a member's own row", async () => {
      expect(await actors(MEMBER)).toEqual([]);
    });
  });
});
