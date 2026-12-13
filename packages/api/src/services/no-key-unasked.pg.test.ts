import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * No key is made unasked, on real PostgreSQL.
 *
 * A key is made only when a person asks for one by name. Three paths once
 * made one for a workspace that had none: signing in, loading the
 * dashboard's workspace list, and making a workspace through the API. Each
 * path is run here against a workspace with no key, and must leave it so.
 *
 * A workspace was also born with one key. It is born with none, by every
 * path that makes one. And deleting a workspace turns off the old keys tied
 * to it, keeping their rows.
 *
 * A key is a `managing_keys` row: there is no other place one is stored.
 *
 * Env-gated like the other proof suites; see pg-proof.ts.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type OrgService = typeof import("./organization-service");
type WorkspaceService = typeof import("./workspace-service");
type App = ReturnType<typeof import("../app").createApiApp>;

let db: Db;
let orgs: OrgService;
let workspaces: WorkspaceService;
let app: App;

const P = "nokey-";

let seq = 0;
const makeUser = async (label: string) => {
  seq += 1;
  const id = `${P}${label}-${seq}`;
  const email = `${id}@example.invalid`;
  await db.user.create({
    data: { id, email, externalAuthId: `${id}-auth`, name: null },
  });
  return { id, email };
};

/** The vault a bootstrap made. A bootstrap that made none fails the test. */
const vaultIdOf = (made: { workspace: { id: string } | null }): string => {
  if (!made.workspace) throw new Error("the bootstrap made no vault");
  return made.workspace.id;
};

/** A person with their own organization and one workspace that has no key. */
const personWithKeylessWorkspace = async (label: string) => {
  const user = await makeUser(label);
  const made = await orgs.ensureUserOrganization(user.id, user.email);
  return {
    user,
    organizationId: made.organization.id,
    workspaceId: vaultIdOf(made),
  };
};

/** Every key of this person, in any organization. */
const keysOf = (userId: string) => db.managingKey.count({ where: { userId } });

/** Every key in this organization, whoever holds it. */
const keysIn = (organizationId: string) =>
  db.managingKey.count({ where: { organizationId } });

let hashSeq = 0;
/** An old key: a hashed row, tied to one workspace. */
const hashedOldKey = (
  organizationId: string,
  userId: string,
  legacyWorkspaceId: string | null,
) => {
  hashSeq += 1;
  return db.managingKey.create({
    data: {
      organizationId,
      userId,
      // Never checked here: these cases read the row, not the key.
      secretHash: `${P}hash-${userId}-${hashSeq}`,
      name: `Older key ${hashSeq}`,
      permissions: ["manage"],
      createdVia: legacyWorkspaceId ? "migrated" : "dashboard",
      legacyWorkspaceId,
    },
    select: { id: true },
  });
};

const revokedAtOf = async (id: string) =>
  (
    await db.managingKey.findUniqueOrThrow({
      where: { id },
      select: { revokedAt: true },
    })
  ).revokedAt;

const reset = async () => {
  const users = await db.user.findMany({
    where: { id: { startsWith: P } },
    select: { id: true },
  });
  const userIds = users.map((u) => u.id);
  if (userIds.length === 0) return;
  const memberships = await db.organizationMember.findMany({
    where: { userId: { in: userIds } },
    select: { organizationId: true },
  });
  const orgIds = [...new Set(memberships.map((m) => m.organizationId))];
  await db.organizationMember.deleteMany({
    where: { userId: { in: userIds } },
  });
  if (orgIds.length > 0) {
    const inOrgs = { workspace: { organizationId: { in: orgIds } } };
    // The sharing rows of a workspace go with it, by cascade.
    await db.policyRuleV2.deleteMany({ where: inOrgs });
    await db.workspace.deleteMany({
      where: { organizationId: { in: orgIds } },
    });
    await db.organization.deleteMany({ where: { id: { in: orgIds } } });
  }
  await db.user.deleteMany({ where: { id: { in: userIds } } });
};

describe.skipIf(!PROOF_URL)("no key is made unasked", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    ({ db } = await import("@onecli/db"));
    const { createApiApp } = await import("../app");
    const { initSessionEnforcer } =
      await import("../providers/session-enforcer");
    initSessionEnforcer(async () => null);
    // A session provider driven by a header the test controls. The id is the
    // externalAuthId, exactly what the real provider hands the route.
    app = createApiApp(
      {
        getSession: async (request: Request) => {
          const who = request.headers.get("x-test-user");
          return who
            ? { id: `${who}-auth`, email: `${who}@example.invalid` }
            : null;
        },
      },
      {
        // Stand-ins for what a build passes, so the routes have what they
        // read on either edition. Each allows everything: these cases are
        // about what is written, never about who may ask.
        hooks: {
          accessCheck: {
            roleOf: async () => "owner",
            canUseVault: async () => true,
            anotherOwnerOf: async () => null,
            seesOrgRules: async () => true,
          },
          sessionThrottle: async (_c, next) => next(),
        },
      },
    );
    orgs = await import("./organization-service");
    workspaces = await import("./workspace-service");
    await reset();
  });

  afterEach(reset);
  afterAll(async () => {
    await db.$disconnect();
  });

  it("signing in answers the workspace and makes no key", async () => {
    const { user, organizationId, workspaceId } =
      await personWithKeylessWorkspace("signin");

    const res = await app.request("/v1/auth/session", {
      headers: { "x-test-user": user.id },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { workspaceId?: string };
    expect(body.workspaceId).toBe(workspaceId);
    expect(await keysOf(user.id)).toBe(0);
    expect(await keysIn(organizationId)).toBe(0);
  });

  it("the dashboard's default-workspace lookup answers it and makes no key", async () => {
    const { user, organizationId, workspaceId } =
      await personWithKeylessWorkspace("lookup");

    const found = await orgs.findUserDefaultWorkspace(user.id);

    expect(found?.id).toBe(workspaceId);
    expect(await keysOf(user.id)).toBe(0);
    expect(await keysIn(organizationId)).toBe(0);
  });

  it("making a workspace through the service makes no key and answers none", async () => {
    const { user, organizationId } = await personWithKeylessWorkspace("make");

    const made = await workspaces.createOrgWorkspace(organizationId, user.id, {
      name: "Second",
    });

    expect(made.apiKey).toBeNull();
    expect(await keysIn(organizationId)).toBe(0);
    expect(await keysOf(user.id)).toBe(0);
  });

  it("a person's first workspace is born with no key", async () => {
    const user = await makeUser("born");

    const made = await orgs.ensureUserOrganization(user.id, user.email);

    expect(made.created).toBe(true);
    expect(await keysOf(user.id)).toBe(0);
    expect(await keysIn(made.organization.id)).toBe(0);
  });

  it("a workspace made from the dashboard is born with no key", async () => {
    const { user, organizationId } = await personWithKeylessWorkspace("dash");

    const made = await workspaces.createWorkspace(
      user.id,
      user.email,
      "Second",
      organizationId,
    );

    expect(await db.workspace.count({ where: { id: made.id } })).toBe(1);
    expect(await keysIn(organizationId)).toBe(0);
    expect(await keysOf(user.id)).toBe(0);
  });

  it("deleting a workspace turns off the old keys tied to it, and keeps their rows", async () => {
    const { user, organizationId, workspaceId } =
      await personWithKeylessWorkspace("delete");
    const second = await workspaces.createWorkspace(
      user.id,
      user.email,
      "Second",
      organizationId,
    );
    const tied = await hashedOldKey(organizationId, user.id, second.id);
    const alreadyOff = await hashedOldKey(organizationId, user.id, second.id);
    const offAt = new Date("2026-01-01T00:00:00Z");
    await db.managingKey.update({
      where: { id: alreadyOff.id },
      data: { revokedAt: offAt },
    });
    const ofTheOther = await hashedOldKey(organizationId, user.id, workspaceId);
    const newKind = await hashedOldKey(organizationId, user.id, null);
    // Control: the counts the cases above read do see a key.
    expect(await keysOf(user.id)).toBe(4);
    expect(await keysIn(organizationId)).toBe(4);

    await workspaces.deleteOrgWorkspace(organizationId, second.id);

    expect(await db.workspace.count({ where: { id: second.id } })).toBe(0);
    // No row went with the workspace.
    expect(await keysOf(user.id)).toBe(4);
    // Turned off, and the row is still there.
    expect(await revokedAtOf(tied.id)).toBeInstanceOf(Date);
    // A key that was already off keeps the time it was turned off.
    expect(await revokedAtOf(alreadyOff.id)).toEqual(offAt);
    // The key of the workspace that stays, and a key tied to no workspace,
    // are untouched.
    expect(await revokedAtOf(ofTheOther.id)).toBeNull();
    expect(await revokedAtOf(newKind.id)).toBeNull();
  });
});
