import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";
import type { SessionFreshness } from "../../providers/session-freshness.js";
import { errorBodySchema } from "./errors.js";

/** What the auth middleware answers today for an org the caller is not in. */
const FOREIGN_ORG_STATUS = 401;
const FOREIGN_ORG_CODE = "unauthenticated";

/**
 * `GET /v2/me` on REAL PostgreSQL through the real HTTP stack:
 *
 *   - two people in two organizations each see only their own memberships;
 *   - a suspended membership is left out;
 *   - another organization's id never appears in the answer;
 *   - `activeOrganizationId` is the auth context's, never the query's;
 *   - nothing but id, email and name comes off the user row;
 *   - an approve-only key is refused (403).
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

const P = "meproof-";
const ORG_A = `${P}org-a`;
const ORG_A2 = `${P}org-a2`;
const ORG_B = `${P}org-b`;
const SUSPENDED_ORG = `${P}org-suspended`;
const USER_A = `${P}user-a`;
const USER_B = `${P}user-b`;
const ORGS = [ORG_A, ORG_A2, ORG_B, SUSPENDED_ORG];
const USERS = [USER_A, USER_B];
const SESSION_A = "Bearer session-of-a";
const SESSION_B = "Bearer session-of-b";

// The sign-in was confirmed a second before the call: requireRecentSignIn
// reads its clock before it awaits this, so a time taken at call time could
// land a millisecond in its future and read as a clock problem.
const freshness: SessionFreshness = {
  lastConfirmedAt: async () => new Date(Date.now() - 1_000),
  confirm: async () => "unsupported",
};

interface MeBody {
  user: Record<string, unknown>;
  organizations: {
    id: string;
    name: string;
    slug: string;
    role: string;
    logoUrl: string | null;
  }[];
  activeOrganizationId: string | null;
}

const me = (authorization: string, org: string, query = "") =>
  app.request(`/v2/me${query}`, {
    headers: { authorization, "x-organization-id": org },
  });

describe.skipIf(!PROOF_URL)("GET /v2/me (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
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
          const auth = request.headers.get("authorization");
          if (auth === SESSION_A)
            return { id: `${USER_A}-auth`, email: `${USER_A}@example.com` };
          if (auth === SESSION_B)
            return { id: `${USER_B}-auth`, email: `${USER_B}@example.com` };
          return null;
        },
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
    await db.auditLog.deleteMany({ where: { userId: { in: USERS } } });
    await db.managingKey.deleteMany({ where: { userId: { in: USERS } } });
    await db.organizationMember.deleteMany({
      where: { organizationId: { in: ORGS } },
    });
    await db.user.deleteMany({ where: { id: { in: USERS } } });
    await db.organization.deleteMany({ where: { id: { in: ORGS } } });

    for (const org of ORGS) {
      await db.organization.create({
        data: { id: org, name: `${org}-name`, slug: `${org}-slug` },
      });
    }
    for (const user of USERS) {
      await db.user.create({
        data: {
          id: user,
          email: `${user}@example.com`,
          name: `${user}-name`,
          externalAuthId: `${user}-auth`,
          emailVerified: true,
        },
      });
    }
    const member = async (
      organizationId: string,
      userId: string,
      role: string,
      createdAt: Date,
      status?: string,
    ) =>
      db.organizationMember.create({
        data: {
          organizationId,
          userId,
          userEmail: `${userId}@example.com`,
          role,
          createdAt,
          ...(status ? { status } : {}),
        },
      });
    // A joined A2 later than A, so "oldest first" is A then A2.
    await member(ORG_A, USER_A, "owner", new Date("2026-01-01T00:00:00Z"));
    await member(ORG_A2, USER_A, "member", new Date("2026-02-01T00:00:00Z"));
    await member(
      SUSPENDED_ORG,
      USER_A,
      "admin",
      new Date("2025-12-01T00:00:00Z"),
      "suspended",
    );
    await member(ORG_B, USER_B, "owner", new Date("2026-01-15T00:00:00Z"));
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("answers the caller's own active memberships, oldest first", async () => {
    const res = await me(SESSION_A, ORG_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as MeBody;
    expect(body).toEqual({
      user: {
        id: USER_A,
        email: `${USER_A}@example.com`,
        name: `${USER_A}-name`,
        signsInWithEmail: false,
      },
      organizations: [
        {
          id: ORG_A,
          name: `${ORG_A}-name`,
          slug: `${ORG_A}-slug`,
          role: "owner",
          logoUrl: null,
        },
        {
          id: ORG_A2,
          name: `${ORG_A2}-name`,
          slug: `${ORG_A2}-slug`,
          role: "member",
          logoUrl: null,
        },
      ],
      activeOrganizationId: ORG_A,
    });
    // The suspended membership and the other person's org never appear.
    const text = JSON.stringify(body);
    expect(text).not.toContain(SUSPENDED_ORG);
    expect(text).not.toContain(ORG_B);
  });

  it("the other person sees only theirs", async () => {
    const res = await me(SESSION_B, ORG_B);
    expect(res.status).toBe(200);
    const body = (await res.json()) as MeBody;
    expect(body.organizations.map((o) => o.id)).toEqual([ORG_B]);
    expect(body.activeOrganizationId).toBe(ORG_B);
    expect(JSON.stringify(body)).not.toContain(ORG_A);
  });

  it("the active org follows the auth context, not the query", async () => {
    const res = await me(
      SESSION_A,
      ORG_A2,
      `?activeOrganizationId=${ORG_B}&organizationId=${ORG_B}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as MeBody;
    expect(body.activeOrganizationId).toBe(ORG_A2);
    expect(JSON.stringify(body)).not.toContain(ORG_B);
  });

  it("refuses an organization the caller is not in, like /v2/keys", async () => {
    const res = await me(SESSION_A, ORG_B);
    const keys = await app.request("/v2/keys", {
      headers: { authorization: SESSION_A, "x-organization-id": ORG_B },
    });
    expect(res.status).toBe(FOREIGN_ORG_STATUS);
    expect(keys.status).toBe(FOREIGN_ORG_STATUS);
    const body = errorBodySchema.parse(await res.json());
    expect(body.error.code).toBe(FOREIGN_ORG_CODE);
    expect(JSON.stringify(body)).not.toContain(`${ORG_B}-name`);
  });

  it("answers exactly its fields: no verification, provider, token or session", async () => {
    const body = (await (await me(SESSION_A, ORG_A)).json()) as MeBody;
    // The stand-in for the /v2 schema walk: any extra field fails here.
    expect(Object.keys(body).sort()).toEqual([
      "activeOrganizationId",
      "organizations",
      "user",
    ]);
    expect(Object.keys(body.user).sort()).toEqual([
      "email",
      "id",
      "name",
      "signsInWithEmail",
    ]);
    expect(body.organizations.length).toBeGreaterThan(0);
    for (const org of body.organizations) {
      expect(Object.keys(org).sort()).toEqual([
        "id",
        "logoUrl",
        "name",
        "role",
        "slug",
      ]);
    }
    const text = JSON.stringify(body);
    for (const leak of ["emailVerified", "externalAuthId", "-auth", "token"]) {
      expect(text).not.toContain(leak);
    }
  });

  it("an approve-only key is refused, a manage key is answered", async () => {
    const make = async (permissions: string[], name: string) => {
      const res = await app.request("/v2/keys", {
        method: "POST",
        headers: {
          authorization: SESSION_A,
          "x-organization-id": ORG_A,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name, permissions }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { key: string }).key;
    };
    const approver = await make(["approve"], "approver");
    const denied = await app.request("/v2/me", {
      headers: { authorization: `Bearer ${approver}` },
    });
    expect(denied.status).toBe(403);
    expect(JSON.stringify(await denied.json())).not.toContain(ORG_A2);

    const manager = await make(["manage"], "manager");
    const ok = await app.request("/v2/me", {
      headers: { authorization: `Bearer ${manager}` },
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as MeBody;
    expect(body.activeOrganizationId).toBe(ORG_A);
    expect(JSON.stringify(body)).not.toContain(manager);
  });

  // The screens' shell asks with no scope at all (apps/web lib/api/me.ts).
  // This suite runs in both CI lanes, so each case below is proven hosted
  // (the cloud lane, where a session that names no scope resolves no
  // organization) and self-hosted (where it would fall back to one).
  const unscoped = (authorization: string, path = "/v2/me") =>
    app.request(path, { headers: { authorization } });

  it("a session that names no scope is answered, with no active organization", async () => {
    const res = await unscoped(SESSION_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as MeBody;
    expect(body.user.id).toBe(USER_A);
    expect(body.organizations.map((o) => o.id)).toEqual([ORG_A, ORG_A2]);
    expect(body.activeOrganizationId).toBeNull();
    const text = JSON.stringify(body);
    expect(text).not.toContain(ORG_B);
    expect(text).not.toContain(SUSPENDED_ORG);
  });

  it("empty scope headers, as the shell sends them, are no scope", async () => {
    const res = await app.request("/v2/me", {
      headers: {
        authorization: SESSION_A,
        "x-organization-id": "",
        "x-workspace-id": "",
      },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as MeBody).activeOrganizationId).toBeNull();
  });

  it("a person with no active membership gets an empty list, never someone else's", async () => {
    await db.organizationMember.deleteMany({ where: { userId: USER_B } });
    const res = await unscoped(SESSION_B);
    expect(res.status).toBe(200);
    const body = (await res.json()) as MeBody;
    expect(body.user.id).toBe(USER_B);
    expect(body.organizations).toEqual([]);
    expect(body.activeOrganizationId).toBeNull();
    expect(JSON.stringify(body)).not.toContain(ORG_A);
  });

  it("no session is still refused, scope or not", async () => {
    expect((await app.request("/v2/me")).status).toBe(401);
    expect((await unscoped("Bearer not-a-session")).status).toBe(401);
  });

  it("other /v2 routes keep their rule for a session that names no scope", async () => {
    // The control for over-widening: only /v2/me opts out. The same
    // unscoped session that /v2/me answers is refused here in both lanes:
    // hosted resolves no organization for it, and self-host falls back only
    // to a workspace the person created, which this fixture has none of.
    expect((await unscoped(SESSION_A)).status).toBe(200);
    expect((await unscoped(SESSION_A, "/v2/keys")).status).toBe(401);
    expect((await unscoped(SESSION_A, "/v2/vaults")).status).toBe(401);
  });

  it("signsInWithEmail is true only with a credential account row of the caller's own", async () => {
    await db.account.deleteMany({ where: { userId: { in: USERS } } });
    await db.account.create({
      data: {
        id: `${P}acct-b`,
        accountId: USER_B,
        providerId: "credential",
        userId: USER_B,
        password: "hash-not-read",
      },
    });
    await db.account.create({
      data: {
        id: `${P}acct-a-google`,
        accountId: `${USER_A}-g`,
        providerId: "google",
        userId: USER_A,
      },
    });
    try {
      const a = (await (await unscoped(SESSION_A)).json()) as MeBody;
      const b = (await (await unscoped(SESSION_B)).json()) as MeBody;
      expect(a.user.signsInWithEmail).toBe(false);
      expect(b.user.signsInWithEmail).toBe(true);
      expect(JSON.stringify(b)).not.toContain("hash-not-read");
    } finally {
      await db.account.deleteMany({ where: { userId: { in: USERS } } });
    }
  });

  describe("PATCH /v2/me", () => {
    const rename = (
      authorization: string,
      body: string,
      contentType = "application/json",
    ) =>
      app.request("/v2/me", {
        method: "PATCH",
        headers: { authorization, "content-type": contentType },
        body,
      });

    it("renames the caller and no one else, trimmed", async () => {
      const res = await rename(
        SESSION_A,
        JSON.stringify({ name: "  Ada L  " }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        id: USER_A,
        email: `${USER_A}@example.com`,
        name: "Ada L",
      });
      const rows = await db.user.findMany({
        where: { id: { in: USERS } },
        select: { id: true, name: true },
        orderBy: { id: "asc" },
      });
      expect(rows).toEqual([
        { id: USER_A, name: "Ada L" },
        { id: USER_B, name: `${USER_B}-name` },
      ]);
    });

    it("works for a person in no organization", async () => {
      await db.organizationMember.deleteMany({ where: { userId: USER_B } });
      const res = await rename(SESSION_B, JSON.stringify({ name: "Solo" }));
      expect(res.status).toBe(200);
    });

    it("refuses an empty name, an unknown field and a too-long name with 422", async () => {
      for (const body of [
        { name: "   " },
        { name: "ok", id: USER_B },
        { name: "x".repeat(256) },
      ]) {
        const res = await rename(SESSION_A, JSON.stringify(body));
        expect(res.status).toBe(422);
      }
      const row = await db.user.findUnique({ where: { id: USER_B } });
      expect(row?.name).toBe(`${USER_B}-name`);
    });

    it("refuses a text/plain or form body: no cross-site simple request gets in", async () => {
      const text = await rename(
        SESSION_A,
        JSON.stringify({ name: "Via text" }),
        "text/plain",
      );
      const form = await rename(
        SESSION_A,
        "name=Via+form",
        "application/x-www-form-urlencoded",
      );
      for (const res of [text, form]) {
        expect(res.status).toBe(400);
        expect(errorBodySchema.parse(await res.json()).error.code).toBe(
          "bad_request",
        );
      }
      const row = await db.user.findUnique({ where: { id: USER_A } });
      expect(row?.name).toBe(`${USER_A}-name`);
    });

    it("refuses a key (403) and no session (401)", async () => {
      const made = await app.request("/v2/keys", {
        method: "POST",
        headers: {
          authorization: SESSION_A,
          "x-organization-id": ORG_A,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "k", permissions: ["manage"] }),
      });
      const { key } = (await made.json()) as { key: string };
      const withKey = await rename(
        `Bearer ${key}`,
        JSON.stringify({ name: "By key" }),
      );
      expect(withKey.status).toBe(403);
      const none = await app.request("/v2/me", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Nobody" }),
      });
      expect(none.status).toBe(401);
      const row = await db.user.findUnique({ where: { id: USER_A } });
      expect(row?.name).toBe(`${USER_A}-name`);
    });
  });
});
