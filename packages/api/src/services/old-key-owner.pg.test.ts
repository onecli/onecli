import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * Whose an old key is, on REAL PostgreSQL, through the three places that
 * take one outside the auth middleware:
 *
 *   - `POST /v1/onboarding/install-complete` (an install script's report);
 *   - `GET /v1/migrate/nanoclaw?key=` (the script names the key's workspace);
 *   - `GET /v1/install/cli?key=` (fetching the script ends onboarding).
 *
 * An old key is a managing key row that holds only its hash, and each of
 * the three finds it by that row. A key with no row answers to no one. So
 * does the key of a person who left, or whose workspace is not in its
 * organization. Two organizations: a key of one never names the other's
 * workspace.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

let db: Db;
let app: Awaited<ReturnType<typeof import("../app.js").createApiApp>>;
let hashCredential: (token: string) => string;
let findOldKeyOwner: typeof import("./old-key-owner.js").findOldKeyOwner;

const P = "oldkeyowner-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const WS = `${P}ws`;
const OTHER_WS = `${P}other-ws`;
const USER = `${P}user`;
const OTHER_USER = `${P}other-user`;
const ORGS = [ORG, OTHER_ORG];
const USERS = [USER, OTHER_USER];
const WORKSPACES = [WS, OTHER_WS];
// Built here, so no key-shaped literal sits in the file. A key's value is
// unique in the whole database and pg files run side by side, so these
// are values no other test file builds.
const KEY = `oc_${"1d".repeat(32)}`;
const OTHER_KEY = `oc_${"2e".repeat(32)}`;
const ORG_KEY = `oc_org_${"3f".repeat(32)}`;

/** An old key as it is stored: a row that holds its hash. */
const moved = (
  key: string,
  userId: string,
  organizationId: string,
  legacyWorkspaceId: string | null,
) =>
  db.managingKey.create({
    data: {
      organizationId,
      userId,
      secretHash: hashCredential(key),
      name: `Older key ${key.slice(-4)}`,
      permissions: ["manage"],
      createdVia: "migrated",
      legacyWorkspaceId,
    },
  });

const reportInstall = (key: string) =>
  app.request("/v1/onboarding/install-complete", {
    method: "POST",
    headers: { "x-api-key": key, "content-type": "application/json" },
    body: JSON.stringify({ type: "install" }),
  });

const nanoclawScript = async (key: string) => {
  const res = await app.request(`/v1/migrate/nanoclaw?key=${key}`);
  expect(res.status).toBe(200);
  return res.text();
};

/** What the script holds for a key whose workspace is not known. */
const NO_WORKSPACE = 'ONECLI_WORKSPACE_ID=""';

const surveyOf = (workspaceId: string) =>
  db.onboardingSurvey.findUnique({
    where: { workspaceId },
    select: { userId: true, userEmail: true },
  });

const onboardingDone = async (userId: string) =>
  (
    await db.user.findUniqueOrThrow({
      where: { id: userId },
      select: { onboardingCompletedAt: true },
    })
  ).onboardingCompletedAt !== null;

describe.skipIf(!PROOF_URL)("whose an old key is (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    ({ db } = await import("@onecli/db"));
    ({ hashCredential } = await import("../lib/credentials.js"));
    ({ findOldKeyOwner } = await import("./old-key-owner.js"));
    const { createApiApp } = await import("../app.js");
    app = createApiApp({ getSession: async () => null });
  });

  const clean = async () => {
    await db.onboardingSurvey.deleteMany({
      where: { workspaceId: { in: WORKSPACES } },
    });
    await db.auditLog.deleteMany({ where: { userId: { in: USERS } } });
    await db.managingKey.deleteMany({ where: { userId: { in: USERS } } });
    await db.workspace.deleteMany({ where: { id: { in: WORKSPACES } } });
    await db.organizationMember.deleteMany({
      where: { organizationId: { in: ORGS } },
    });
    await db.user.deleteMany({ where: { id: { in: USERS } } });
    await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  };

  beforeEach(async () => {
    await clean();

    for (const [org, user, ws] of [
      [ORG, USER, WS],
      [OTHER_ORG, OTHER_USER, OTHER_WS],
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
        data: { id: ws, name: ws, organizationId: org, createdByUserId: user },
      });
    }
  });

  afterAll(async () => {
    if (db) await clean();
    await db?.$disconnect();
  });

  it("an install script's report finds an old key by its hashed row", async () => {
    await moved(KEY, USER, ORG, WS);

    expect((await reportInstall(KEY)).status).toBe(200);
    expect(await surveyOf(WS)).toEqual({
      userId: USER,
      userEmail: `${USER}@example.com`,
    });
    expect(await onboardingDone(USER)).toBe(true);
  });

  it("the migration script names the workspace of an old key", async () => {
    await moved(KEY, USER, ORG, WS);

    const script = await nanoclawScript(KEY);
    expect(script).toContain(`ONECLI_WORKSPACE_ID="${WS}"`);
    expect(await onboardingDone(USER)).toBe(true);
  });

  it("fetching the install script with an old key ends onboarding", async () => {
    await moved(KEY, USER, ORG, WS);
    expect(await onboardingDone(USER)).toBe(false);

    const res = await app.request(`/v1/install/cli?key=${KEY}`);
    expect(res.status).toBe(200);
    expect(await onboardingDone(USER)).toBe(true);
  });

  it("a key no row answers to is found by none", async () => {
    // The exact old shape, and no row holds its hash.
    expect(KEY).toMatch(/^oc_[0-9a-f]{64}$/);
    expect(await db.managingKey.count({ where: { userId: USER } })).toBe(0);

    expect(await findOldKeyOwner(KEY)).toBeNull();
    expect((await reportInstall(KEY)).status).toBe(401);
    expect(await nanoclawScript(KEY)).toContain(NO_WORKSPACE);
    // The script is still served (it is the same for everyone), and the
    // fetch ends no one's onboarding.
    const script = await app.request(`/v1/install/cli?key=${KEY}`);
    expect(script.status).toBe(200);
    expect(await surveyOf(WS)).toBeNull();
    expect(await onboardingDone(USER)).toBe(false);
  });

  it("an old key of a person who left, or who is suspended, answers to no one", async () => {
    await moved(KEY, USER, ORG, WS);
    await db.organizationMember.updateMany({
      where: { organizationId: ORG, userId: USER },
      data: { status: "suspended" },
    });
    expect(await findOldKeyOwner(KEY)).toBeNull();
    expect((await reportInstall(KEY)).status).toBe(401);
    expect(await nanoclawScript(KEY)).toContain(NO_WORKSPACE);

    await db.organizationMember.deleteMany({
      where: { organizationId: ORG, userId: USER },
    });
    expect(await findOldKeyOwner(KEY)).toBeNull();
    expect((await reportInstall(KEY)).status).toBe(401);
    expect(await surveyOf(WS)).toBeNull();
    expect(await onboardingDone(USER)).toBe(false);
  });

  it("an old key of a person who left its organization answers to no one, though they are a member of another", async () => {
    await moved(KEY, USER, ORG, WS);
    await db.organizationMember.deleteMany({
      where: { organizationId: ORG, userId: USER },
    });
    await db.organizationMember.create({
      data: {
        organizationId: OTHER_ORG,
        userId: USER,
        userEmail: `${USER}@example.com`,
        role: "owner",
      },
    });

    expect(await findOldKeyOwner(KEY)).toBeNull();
    expect((await reportInstall(KEY)).status).toBe(401);
    expect(await nanoclawScript(KEY)).toContain(NO_WORKSPACE);
    expect(await surveyOf(WS)).toBeNull();
  });

  it("each organization's old key names its own workspace, never the other's", async () => {
    await moved(KEY, USER, ORG, WS);
    await moved(OTHER_KEY, OTHER_USER, OTHER_ORG, OTHER_WS);

    expect(await findOldKeyOwner(KEY)).toEqual({
      userId: USER,
      userEmail: `${USER}@example.com`,
      workspaceId: WS,
    });
    expect(await findOldKeyOwner(OTHER_KEY)).toEqual({
      userId: OTHER_USER,
      userEmail: `${OTHER_USER}@example.com`,
      workspaceId: OTHER_WS,
    });
    const script = await nanoclawScript(OTHER_KEY);
    expect(script).toContain(`ONECLI_WORKSPACE_ID="${OTHER_WS}"`);
    expect(script).not.toContain(WS);
  });

  it("an old key whose workspace is in another organization answers to no one", async () => {
    // A row that names the other organization's workspace: the planted
    // foreign id. The lookup is fenced by the key's own organization.
    await moved(KEY, USER, ORG, OTHER_WS);

    expect(await findOldKeyOwner(KEY)).toBeNull();
    expect((await reportInstall(KEY)).status).toBe(401);
    expect(await nanoclawScript(KEY)).toContain(NO_WORKSPACE);
    expect(await surveyOf(OTHER_WS)).toBeNull();
  });

  it("an old key that names no workspace, or a workspace that is gone, answers to no one", async () => {
    await moved(KEY, USER, ORG, null);
    expect(await findOldKeyOwner(KEY)).toBeNull();

    await db.managingKey.deleteMany({ where: { userId: USER } });
    await moved(KEY, USER, ORG, `${P}no-such-workspace`);
    expect(await findOldKeyOwner(KEY)).toBeNull();
    expect((await reportInstall(KEY)).status).toBe(401);
  });

  it("an old organization key has an owner and no workspace", async () => {
    await moved(ORG_KEY, USER, ORG, null);

    expect(await findOldKeyOwner(ORG_KEY)).toEqual({
      userId: USER,
      userEmail: `${USER}@example.com`,
      workspaceId: null,
    });
  });

  it("a revoked or expired old key answers to no one", async () => {
    const row = await moved(KEY, USER, ORG, WS);
    await db.managingKey.update({
      where: { id: row.id },
      data: { revokedAt: new Date() },
    });
    expect(await findOldKeyOwner(KEY)).toBeNull();

    await db.managingKey.update({
      where: { id: row.id },
      data: { revokedAt: null, expiresAt: new Date(Date.now() - 1000) },
    });
    expect(await findOldKeyOwner(KEY)).toBeNull();
    expect((await reportInstall(KEY)).status).toBe(401);
  });

  it("no answer and no stored row of the three carries the key", async () => {
    await moved(KEY, USER, ORG, WS);

    const report = await reportInstall(KEY);
    expect(await report.text()).not.toContain(KEY);
    const survey = await db.onboardingSurvey.findUnique({
      where: { workspaceId: WS },
    });
    expect(JSON.stringify(survey)).not.toContain(KEY);
    const rows = await db.managingKey.findMany({ where: { userId: USER } });
    expect(JSON.stringify(rows)).not.toContain(KEY);
  });
});
