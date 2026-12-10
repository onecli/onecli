import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { seedOldKey } from "../../testing/old-key.js";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";
import type { SessionFreshness } from "../../providers/session-freshness.js";

/**
 * `/v2/keys` and the managing key check, on REAL PostgreSQL through the real
 * HTTP stack (auth middleware, key lookup, the partial name index, audit):
 *
 *   - a session that confirmed it's them makes a key, gets it once, and the
 *     row holds only its hash;
 *   - the key works on `/v1` and `/v2`, is fenced to its organization and
 *     person, and stops at once on revoke, on expiry, and when its person
 *     leaves;
 *   - a key cannot make a key, and a stale session cannot either;
 *   - a second live key with the same name is a 409, a revoked one frees it;
 *   - an old `oc_` key hashed into a managing key keeps working on its one
 *     workspace, and an old `oc_org_` key on its organization;
 *   - no token reaches an audit row.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let hashCredential: (token: string) => string;

const P = "mkeyproof-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const WS = `${P}ws`;
const WS2 = `${P}ws2`;
const OTHER_WS = `${P}other-ws`;
const USER = `${P}user`;
const OTHER_USER = `${P}other-user`;
const SESSION = "Bearer session-of-user";
const OLD_WS_KEY = `oc_${"a1".repeat(32)}`;
const OLD_ORG_KEY = `oc_org_${"b2".repeat(32)}`;

/** The session this suite signs in with, and when it last confirmed. */
let confirmedAt: Date | null = null;

const freshness: SessionFreshness = {
  lastConfirmedAt: async (request) =>
    request.headers.get("authorization") === SESSION ? confirmedAt : null,
  confirm: async () => "unsupported",
};

const sessionHeaders = {
  authorization: SESSION,
  "x-organization-id": ORG,
  "content-type": "application/json",
};

const keyHeaders = (token: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  ...extra,
});

const makeKey = async (body: Record<string, unknown>) =>
  app.request("/v2/keys", {
    method: "POST",
    headers: sessionHeaders,
    body: JSON.stringify(body),
  });

const created = async (res: Response) =>
  (await res.json()) as { id: string; key: string; expiresAt: string | null };

describe.skipIf(!PROOF_URL)("managing keys (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    ({ db } = await import("@onecli/db"));
    ({ hashCredential } = await import("../credentials.js"));
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    initSessionEnforcer(async () => null);
    // A stand-in for the build's access checker, passed the way a build
    // passes its own: every user here owns their organization, so a
    // workspace in it is theirs. The real checker is private code with its
    // own tests.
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
    const users = [USER, OTHER_USER];
    await db.auditLog.deleteMany({ where: { userId: { in: users } } });
    await db.managingKey.deleteMany({ where: { userId: { in: users } } });
    await db.workspace.deleteMany({
      where: { id: { in: [WS, WS2, OTHER_WS] } },
    });
    await db.organizationMember.deleteMany({
      where: { organizationId: { in: [ORG, OTHER_ORG] } },
    });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.organization.deleteMany({
      where: { id: { in: [ORG, OTHER_ORG] } },
    });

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
        data: {
          id: ws,
          name: ws,
          organizationId: org,
          createdByUserId: user,
        },
      });
    }
    await db.workspace.create({
      data: { id: WS2, name: WS2, organizationId: ORG, createdByUserId: USER },
    });
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("makes a key once, stores only its hash, and the key works", async () => {
    const res = await makeKey({ name: "ci" });
    expect(res.status).toBe(201);
    const key = await created(res);
    expect(key.key).toMatch(/^oc_key_[a-z2-7]{12}_[0-9A-Za-z]{43}$/);
    // Default expiry: 90 days.
    const days =
      (new Date(key.expiresAt ?? 0).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThan(90.1);

    const row = await db.managingKey.findUniqueOrThrow({
      where: { id: key.id },
    });
    expect(row.secretHash).toBe(hashCredential(key.key));
    expect(JSON.stringify(row)).not.toContain(key.key);
    expect(row.permissions).toEqual(["manage"]);

    // Works on /v1 and /v2.
    const user = await app.request("/v1/user", {
      headers: keyHeaders(key.key),
    });
    expect(user.status).toBe(200);
    const list = await app.request("/v2/keys", {
      headers: keyHeaders(key.key),
    });
    expect(list.status).toBe(200);
    const page = (await list.json()) as { data: { id: string }[] };
    expect(page.data.map((k) => k.id)).toEqual([key.id]);
    expect(JSON.stringify(page)).not.toContain(key.key);

    // A workspace route needs the header, and the person must reach it.
    const scoped = await app.request("/v1/counts", {
      headers: keyHeaders(key.key, { "x-workspace-id": WS2 }),
    });
    expect(scoped.status).toBe(200);
    const foreign = await app.request("/v1/counts", {
      headers: keyHeaders(key.key, { "x-workspace-id": OTHER_WS }),
    });
    expect(foreign.status).toBe(401);

    // Audited with ids only.
    const audits = await db.auditLog.findMany({ where: { userId: USER } });
    expect(audits.map((a) => a.action)).toEqual(["create"]);
    expect(JSON.stringify(audits)).not.toContain(key.key);
  });

  it("refuses a key that makes a key, and a stale session", async () => {
    const key = await created(await makeKey({ name: "first" }));
    const byKey = await app.request("/v2/keys", {
      method: "POST",
      headers: keyHeaders(key.key),
      body: JSON.stringify({ name: "second" }),
    });
    expect(byKey.status).toBe(403);

    confirmedAt = new Date(Date.now() - 11 * 60 * 1000);
    const stale = await makeKey({ name: "second" });
    expect(stale.status).toBe(403);
    const body = (await stale.json()) as {
      error: { details: { issue: string }[] };
    };
    expect(body.error.details[0]?.issue).toBe("reauthentication_required");
    expect(await db.managingKey.count({ where: { userId: USER } })).toBe(1);
  });

  it("a live name is taken, a revoked one frees it", async () => {
    const first = await created(await makeKey({ name: "same" }));
    expect((await makeKey({ name: "same" })).status).toBe(409);
    const del = await app.request(`/v2/keys/${first.id}`, {
      method: "DELETE",
      headers: sessionHeaders,
    });
    expect(del.status).toBe(204);
    expect((await makeKey({ name: "same" })).status).toBe(201);
  });

  it("stops on revoke, on expiry and when its person leaves", async () => {
    const a = await created(await makeKey({ name: "a" }));
    const b = await created(await makeKey({ name: "b" }));
    const c = await created(await makeKey({ name: "c", expiresInDays: null }));
    expect(c.expiresAt).toBeNull();

    await app.request(`/v2/keys/${a.id}`, {
      method: "DELETE",
      headers: keyHeaders(b.key),
    });
    const afterRevoke = await app.request("/v1/user", {
      headers: keyHeaders(a.key),
    });
    expect(afterRevoke.status).toBe(401);

    await db.managingKey.update({
      where: { id: b.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(
      (await app.request("/v1/user", { headers: keyHeaders(b.key) })).status,
    ).toBe(401);

    expect(
      (await app.request("/v1/user", { headers: keyHeaders(c.key) })).status,
    ).toBe(200);
    await db.organizationMember.updateMany({
      where: { organizationId: ORG, userId: USER },
      data: { status: "suspended" },
    });
    expect(
      (await app.request("/v1/user", { headers: keyHeaders(c.key) })).status,
    ).toBe(401);
  });

  it("is fenced to its person: another's key id is a 404", async () => {
    const mine = await created(await makeKey({ name: "mine" }));
    await db.managingKey.create({
      data: {
        organizationId: OTHER_ORG,
        userId: OTHER_USER,
        tokenId: "zzzzzzzzzzzz",
        secretHash: "f".repeat(64),
        name: "theirs",
        permissions: ["manage"],
        createdVia: "dashboard",
      },
    });
    const theirs = await db.managingKey.findFirstOrThrow({
      where: { userId: OTHER_USER },
    });
    const read = await app.request(`/v2/keys/${theirs.id}`, {
      headers: keyHeaders(mine.key),
    });
    expect(read.status).toBe(404);
    const del = await app.request(`/v2/keys/${theirs.id}`, {
      method: "DELETE",
      headers: keyHeaders(mine.key),
    });
    expect(del.status).toBe(404);
    expect(
      (await db.managingKey.findUniqueOrThrow({ where: { id: theirs.id } }))
        .revokedAt,
    ).toBeNull();
  });

  it("lists only the caller's own keys: another member's onecli login in the same organization is not there", async () => {
    // The dashboard's "<first name> is connected" line reads this list, so
    // one person's sign-in must never light it for another.
    await db.organizationMember.create({
      data: {
        organizationId: ORG,
        userId: OTHER_USER,
        userEmail: `${OTHER_USER}@example.com`,
        role: "member",
      },
    });
    await db.managingKey.create({
      data: {
        organizationId: ORG,
        userId: OTHER_USER,
        tokenId: "yyyyyyyyyyyy",
        secretHash: "e".repeat(64),
        name: "onecli login on a terminal",
        permissions: ["manage"],
        createdVia: "cli_login",
        agentKind: "claude",
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const mine = await created(await makeKey({ name: "mine" }));
    const res = await app.request("/v2/keys", { headers: sessionHeaders });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as {
      data: { id: string; createdVia: string }[];
    };
    expect(data.map((k) => k.id)).toEqual([mine.id]);
    expect(data.some((k) => k.createdVia === "cli_login")).toBe(false);
  });

  it("an approve-only key reaches no manage route", async () => {
    const key = await created(
      await makeKey({ name: "approver", permissions: ["approve"] }),
    );
    const res = await app.request("/v1/user", { headers: keyHeaders(key.key) });
    expect(res.status).toBe(403);
    const list = await app.request("/v2/keys", {
      headers: keyHeaders(key.key),
    });
    expect(list.status).toBe(403);
  });

  it("only an approve key reads access requests", async () => {
    const manager = await created(
      await makeKey({ name: "manage", permissions: ["manage"] }),
    );
    for (const path of ["/v2/access-requests", "/v2/access-requests/any"]) {
      const res = await app.request(path, {
        headers: keyHeaders(manager.key),
      });
      expect(res.status, path).toBe(403);
    }
    const answer = await app.request("/v2/access-requests/any", {
      method: "PATCH",
      headers: keyHeaders(manager.key),
      body: JSON.stringify({ decision: "allow" }),
    });
    expect(answer.status).toBe(403);
    const approver = await created(
      await makeKey({ name: "answers", permissions: ["approve"] }),
    );
    // The approve key is let in: the list answers, and an id nobody has is
    // not found (not refused).
    for (const [path, status] of [
      ["/v2/access-requests", 200],
      ["/v2/access-requests/any", 404],
    ] as const) {
      const res = await app.request(path, {
        headers: keyHeaders(approver.key),
      });
      expect(res.status, path).toBe(status);
    }
  });

  it("an old oc_ key, stored as its hash, keeps its one workspace", async () => {
    await seedOldKey({
      key: OLD_WS_KEY,
      userId: USER,
      organizationId: ORG,
      workspaceId: WS,
    });
    const own = await app.request("/v1/counts", {
      headers: keyHeaders(OLD_WS_KEY),
    });
    expect(own.status).toBe(200);
    // The header cannot move it to another workspace.
    const moved = await app.request("/v1/counts", {
      headers: keyHeaders(OLD_WS_KEY, { "x-workspace-id": WS2 }),
    });
    expect(moved.status).toBe(200);
    const agents = await app.request("/v1/workspaces/" + WS2, {
      method: "PATCH",
      headers: keyHeaders(OLD_WS_KEY),
      body: JSON.stringify({ name: "x" }),
    });
    expect(agents.status).toBe(404);
  });

  it("an old oc_org_ key, stored as its hash, works on its organization", async () => {
    await seedOldKey({
      key: OLD_ORG_KEY,
      userId: USER,
      organizationId: ORG,
      workspaceId: null,
    });
    const user = await app.request("/v1/user", {
      headers: keyHeaders(OLD_ORG_KEY),
    });
    expect(user.status).toBe(200);
    const scoped = await app.request("/v1/counts", {
      headers: keyHeaders(OLD_ORG_KEY, { "x-workspace-id": WS2 }),
    });
    expect(scoped.status).toBe(200);
  });

  it("an old key that no row holds is refused: nothing else stores a key", async () => {
    // Both shapes, with no row for either. The same token works in the
    // cases above once its hashed row exists.
    for (const token of [OLD_WS_KEY, OLD_ORG_KEY]) {
      const res = await app.request("/v1/counts", {
        headers: keyHeaders(token, { "x-workspace-id": WS }),
      });
      expect(res.status, token.slice(0, 7)).toBe(401);
    }
    // A row that is not an old key's (`createdVia` is not `migrated`) does
    // not answer for the token either, even with its exact hash.
    await db.managingKey.create({
      data: {
        organizationId: ORG,
        userId: USER,
        secretHash: hashCredential(OLD_WS_KEY),
        name: "Not an old key",
        permissions: ["manage"],
        createdVia: "api",
        legacyWorkspaceId: WS,
      },
    });
    const res = await app.request("/v1/counts", {
      headers: keyHeaders(OLD_WS_KEY),
    });
    expect(res.status).toBe(401);
  });
});
