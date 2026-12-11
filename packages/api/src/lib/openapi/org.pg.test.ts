import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";
import type { OrgRole } from "../../providers/types.js";
import { errorBodySchema } from "./errors.js";

/**
 * `PATCH /v2/org` and `DELETE /v2/org` on REAL PostgreSQL through the real
 * HTTP stack:
 *
 *   - the owner renames (trimmed, audited) and deletes (gone, 204);
 *   - an admin and a member are refused 403, and nothing changes;
 *   - another organization's id in the header is refused, and that
 *     organization is untouched;
 *   - a key is refused (session only);
 *   - a text/plain or form body is refused (CSRF: JSON only).
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

/** What the auth middleware answers today for an org the caller is not in
 *  (the same as `/v2/me` and `/v2/keys`): refused before the handler. */
const FOREIGN_ORG_STATUS = 401;

type Db = typeof import("@onecli/db").db;

let db: Db;
type App = Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let app: App;
/** The same stack on the default access check (no private code), which
 *  reads every active member as `owner`: the stored row must still decide. */
let defaultApp: App;

const P = "v2orgproof-";
const ORG_A = `${P}org-a`;
const ORG_B = `${P}org-b`;
const OWNER = `${P}owner`;
const ADMIN = `${P}admin`;
const MEMBER = `${P}member`;
const OTHER = `${P}other-owner`;
const ORGS = [ORG_A, ORG_B];
const USERS = [OWNER, ADMIN, MEMBER, OTHER];
const session = (user: string) => `Bearer session-${user}`;

const call = (
  method: "PATCH" | "DELETE",
  user: string,
  org: string,
  body?: string,
  contentType = "application/json",
  on: App = app,
) =>
  on.request("/v2/org", {
    method,
    headers: {
      authorization: session(user),
      "x-organization-id": org,
      ...(body !== undefined ? { "content-type": contentType } : {}),
    },
    body,
  });

const nameOf = async (org: string) =>
  (await db.organization.findUnique({ where: { id: org } }))?.name ?? null;

describe.skipIf(!PROOF_URL)("/v2/org (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    ({ db } = await import("@onecli/db"));
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    initSessionEnforcer(async () => null);
    // The stored role of an active membership, as the real access check.
    const roleOf = async (
      userId: string,
      organizationId: string,
    ): Promise<OrgRole | null> => {
      const m = await db.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId, userId } },
        select: { role: true, status: true },
      });
      if (!m || m.status === "suspended") return null;
      return m.role === "owner" || m.role === "admin" ? m.role : "member";
    };
    const { ownerOfOwnOrganization } =
      await import("../../providers/access-check.js");
    const make = (accessCheck: typeof ownerOfOwnOrganization) =>
      createApiApp(
        {
          getSession: async (request) => {
            const auth = request.headers.get("authorization") ?? "";
            const user = USERS.find((u) => auth === session(u));
            return user
              ? { id: `${user}-auth`, email: `${user}@ex.com` }
              : null;
          },
        },
        {
          sessionFreshness: {
            lastConfirmedAt: async () => new Date(Date.now() - 1_000),
            confirm: async () => "unsupported",
          },
          hooks: { accessCheck },
        },
      );
    app = make({
      roleOf,
      canUseVault: async (userId, vault) =>
        (await roleOf(userId, vault.organizationId)) !== null,
      anotherOwnerOf: async () => null,
      seesOrgRules: async () => false,
    });
    defaultApp = make(ownerOfOwnOrganization);
  });

  beforeEach(async () => {
    await db.auditLog.deleteMany({ where: { organizationId: { in: ORGS } } });
    await db.managingKey.deleteMany({ where: { userId: { in: USERS } } });
    await db.workspace.deleteMany({ where: { organizationId: { in: ORGS } } });
    await db.organizationMember.deleteMany({
      where: { organizationId: { in: ORGS } },
    });
    await db.user.deleteMany({ where: { id: { in: USERS } } });
    await db.organization.deleteMany({ where: { id: { in: ORGS } } });

    for (const org of ORGS) {
      await db.organization.create({
        data: { id: org, name: `${org}-name`, slug: `${org}-slug` },
      });
      await db.workspace.create({
        data: { id: `${org}-ws`, name: "ws", organizationId: org },
      });
    }
    for (const user of USERS) {
      await db.user.create({
        data: {
          id: user,
          email: `${user}@ex.com`,
          name: user,
          externalAuthId: `${user}-auth`,
          emailVerified: true,
        },
      });
    }
    const member = (organizationId: string, userId: string, role: string) =>
      db.organizationMember.create({
        data: { organizationId, userId, userEmail: `${userId}@ex.com`, role },
      });
    await member(ORG_A, OWNER, "owner");
    await member(ORG_A, ADMIN, "admin");
    await member(ORG_A, MEMBER, "member");
    await member(ORG_B, OTHER, "owner");
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  describe("PATCH /v2/org", () => {
    it("the owner renames, trimmed, and it is audited", async () => {
      const res = await call(
        "PATCH",
        OWNER,
        ORG_A,
        JSON.stringify({ name: "  Acme  " }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        id: ORG_A,
        name: "Acme",
        slug: `${ORG_A}-slug`,
      });
      expect(await nameOf(ORG_A)).toBe("Acme");
      expect(await nameOf(ORG_B)).toBe(`${ORG_B}-name`);
      const audit = await db.auditLog.findMany({
        where: { organizationId: ORG_A },
        select: { action: true, resource: true, userId: true, metadata: true },
      });
      expect(audit).toEqual([
        {
          action: "update",
          resource: "organization",
          userId: OWNER,
          metadata: { organizationId: ORG_A, name: "Acme" },
        },
      ]);
    });

    it("an admin and a member are refused 403, the name stays", async () => {
      for (const user of [ADMIN, MEMBER]) {
        const res = await call(
          "PATCH",
          user,
          ORG_A,
          JSON.stringify({ name: "Taken over" }),
        );
        expect(res.status).toBe(403);
        expect(errorBodySchema.parse(await res.json()).error.code).toBe(
          "forbidden",
        );
      }
      expect(await nameOf(ORG_A)).toBe(`${ORG_A}-name`);
    });

    it("on the default access check (every member reads as owner) an admin is still refused 403", async () => {
      const res = await call(
        "PATCH",
        ADMIN,
        ORG_A,
        JSON.stringify({ name: "Taken over" }),
        "application/json",
        defaultApp,
      );
      expect(res.status).toBe(403);
      expect(await nameOf(ORG_A)).toBe(`${ORG_A}-name`);
    });

    it("another organization's id is refused, and that org is untouched", async () => {
      const res = await call(
        "PATCH",
        OWNER,
        ORG_B,
        JSON.stringify({ name: "Not yours" }),
      );
      expect(res.status).toBe(FOREIGN_ORG_STATUS);
      expect(await nameOf(ORG_B)).toBe(`${ORG_B}-name`);
      expect(JSON.stringify(await res.json())).not.toContain(`${ORG_B}-name`);
    });

    it("refuses an empty, too long or unknown-field body with 422", async () => {
      for (const body of [
        { name: "  " },
        { name: "x".repeat(256) },
        { name: "ok", id: ORG_B },
      ]) {
        const res = await call("PATCH", OWNER, ORG_A, JSON.stringify(body));
        expect(res.status).toBe(422);
      }
      expect(await nameOf(ORG_A)).toBe(`${ORG_A}-name`);
    });

    it("refuses a text/plain or form body (no cross-site simple request)", async () => {
      const sent = [
        await call(
          "PATCH",
          OWNER,
          ORG_A,
          JSON.stringify({ name: "Via text" }),
          "text/plain",
        ),
        await call(
          "PATCH",
          OWNER,
          ORG_A,
          "name=Via+form",
          "application/x-www-form-urlencoded",
        ),
      ];
      for (const res of sent) {
        expect(res.status).toBe(400);
        expect(errorBodySchema.parse(await res.json()).error.code).toBe(
          "bad_request",
        );
      }
      expect(await nameOf(ORG_A)).toBe(`${ORG_A}-name`);
    });
  });

  describe("POST /v2/organizations", () => {
    const create = (
      authorization: string,
      body: string,
      contentType = "application/json",
    ) =>
      app.request("/v2/organizations", {
        method: "POST",
        headers: { authorization, "content-type": contentType },
        body,
      });

    const ownedBy = (userId: string) =>
      db.organizationMember.findMany({
        where: { userId, role: "owner" },
        select: { organizationId: true },
      });

    const cleanUpOwned = async (userId: string) => {
      const ids = (await ownedBy(userId))
        .map((m) => m.organizationId)
        .filter((id) => !ORGS.includes(id));
      for (const id of ids) {
        const { deleteOrganization } =
          await import("../../services/organization-lifecycle.js");
        await deleteOrganization(id, userId);
      }
    };

    it("a person with no org of their own makes one: 201, owner, a first vault, audited, onboarding done", async () => {
      try {
        const res = await create(
          session(MEMBER),
          JSON.stringify({ name: "  Mine  " }),
        );
        expect(res.status).toBe(201);
        const body = (await res.json()) as {
          organization: { id: string; name: string; slug: string };
          vaultId: string;
        };
        expect(body.organization.name).toBe("Mine");
        expect(Object.keys(body).sort()).toEqual(["organization", "vaultId"]);
        const membership = await db.organizationMember.findUnique({
          where: {
            organizationId_userId: {
              organizationId: body.organization.id,
              userId: MEMBER,
            },
          },
          select: { role: true },
        });
        expect(membership?.role).toBe("owner");
        const vault = await db.workspace.findUnique({
          where: { id: body.vaultId },
          select: { organizationId: true },
        });
        expect(vault?.organizationId).toBe(body.organization.id);
        const audit = await db.auditLog.findMany({
          where: {
            organizationId: body.organization.id,
            resource: "organization",
          },
          select: { action: true, userId: true },
        });
        expect(audit).toEqual([{ action: "create", userId: MEMBER }]);
        const user = await db.user.findUnique({
          where: { id: MEMBER },
          select: { onboardingCompletedAt: true },
        });
        expect(user?.onboardingCompletedAt).not.toBeNull();
      } finally {
        await cleanUpOwned(MEMBER);
      }
    });

    it("at the cap (one owned org) it is refused 403 and makes nothing", async () => {
      const before = (await ownedBy(OWNER)).length;
      const res = await create(
        session(OWNER),
        JSON.stringify({ name: "Second" }),
      );
      expect(res.status).toBe(403);
      expect((await ownedBy(OWNER)).length).toBe(before);
    });

    it("refuses a key (403) and no session (401)", async () => {
      const made = await app.request("/v2/keys", {
        method: "POST",
        headers: {
          authorization: session(OWNER),
          "x-organization-id": ORG_A,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "k", permissions: ["manage"] }),
      });
      const { key } = (await made.json()) as { key: string };
      expect(
        (await create(`Bearer ${key}`, JSON.stringify({ name: "By key" })))
          .status,
      ).toBe(403);
      expect(
        (await create("Bearer nobody", JSON.stringify({ name: "Nobody" })))
          .status,
      ).toBe(401);
      expect((await ownedBy(MEMBER)).length).toBe(0);
    });

    it("refuses a text/plain or form body, an empty name and an unknown field", async () => {
      const sent = [
        await create(
          session(MEMBER),
          JSON.stringify({ name: "Via text" }),
          "text/plain",
        ),
        await create(
          session(MEMBER),
          "name=Via+form",
          "application/x-www-form-urlencoded",
        ),
      ];
      for (const res of sent) expect(res.status).toBe(400);
      for (const body of [{ name: " " }, { name: "ok", ownerId: OTHER }]) {
        expect(
          (await create(session(MEMBER), JSON.stringify(body))).status,
        ).toBe(422);
      }
      expect((await ownedBy(MEMBER)).length).toBe(0);
    });
  });

  describe("DELETE /v2/org", () => {
    it("an admin is refused 403, and the org stays", async () => {
      const res = await call("DELETE", ADMIN, ORG_A);
      expect(res.status).toBe(403);
      expect(await nameOf(ORG_A)).toBe(`${ORG_A}-name`);
    });

    it("a member is refused 403, and the org stays", async () => {
      const res = await call("DELETE", MEMBER, ORG_A);
      expect(res.status).toBe(403);
      expect(await nameOf(ORG_A)).toBe(`${ORG_A}-name`);
    });

    it("on the default access check an admin is still refused 403, not 500", async () => {
      const res = await call(
        "DELETE",
        ADMIN,
        ORG_A,
        undefined,
        "application/json",
        defaultApp,
      );
      expect(res.status).toBe(403);
      expect(await nameOf(ORG_A)).toBe(`${ORG_A}-name`);
    });

    it("another organization's id is refused, and that org stays", async () => {
      const res = await call("DELETE", OWNER, ORG_B);
      expect(res.status).toBe(FOREIGN_ORG_STATUS);
      expect(await nameOf(ORG_B)).toBe(`${ORG_B}-name`);
    });

    it("a key is refused, even the owner's manage key", async () => {
      const made = await app.request("/v2/keys", {
        method: "POST",
        headers: {
          authorization: session(OWNER),
          "x-organization-id": ORG_A,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "k", permissions: ["manage"] }),
      });
      expect(made.status).toBe(201);
      const { key } = (await made.json()) as { key: string };
      const res = await app.request("/v2/org", {
        method: "DELETE",
        headers: { authorization: `Bearer ${key}` },
      });
      expect(res.status).toBe(403);
      expect(await nameOf(ORG_A)).toBe(`${ORG_A}-name`);
    });

    it("the owner deletes: 204, the org and its workspaces are gone, the other org stays", async () => {
      const res = await call("DELETE", OWNER, ORG_A);
      expect(res.status).toBe(204);
      expect(await nameOf(ORG_A)).toBeNull();
      expect(
        await db.workspace.count({ where: { organizationId: ORG_A } }),
      ).toBe(0);
      expect(await nameOf(ORG_B)).toBe(`${ORG_B}-name`);
      expect(
        await db.workspace.count({ where: { organizationId: ORG_B } }),
      ).toBe(1);
    });
  });
});
