import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";
import type { OrgRole } from "../../providers/types.js";
import { errorBodySchema } from "./errors.js";

/**
 * The organization's logo on REAL PostgreSQL through the real HTTP stack:
 *
 *   - the owner sets one (raster, by its bytes), it is audited, `/v2/me`
 *     lists its URL, and that URL serves it with no credential;
 *   - a new upload rotates the key, so the old URL stops serving;
 *   - an admin, a member, another organization and a key are refused, and
 *     nothing changes;
 *   - an SVG, an empty or an oversized body is refused;
 *   - removing it, or deleting the organization, removes the row.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

/** What the auth middleware answers for an org the caller is not in. */
const FOREIGN_ORG_STATUS = 401;

type Db = typeof import("@onecli/db").db;

let db: Db;
type App = Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let app: App;
/** The default access check (no private code) reads every member as
 *  `owner`: the stored role must still decide. */
let defaultApp: App;

const P = "v2orglogoproof-";
const ORG_A = `${P}org-a`;
const ORG_B = `${P}org-b`;
const OWNER = `${P}owner`;
const ADMIN = `${P}admin`;
const MEMBER = `${P}member`;
const OTHER = `${P}other-owner`;
const ORGS = [ORG_A, ORG_B];
const USERS = [OWNER, ADMIN, MEMBER, OTHER];
const session = (user: string) => `Bearer session-${user}`;

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from("WEBP"),
]);
const SVG = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
);

const put = (
  user: string,
  org: string,
  body: Buffer | undefined,
  contentType = "image/png",
  on: App = app,
) =>
  on.request("/v2/org/logo", {
    method: "PUT",
    headers: {
      authorization: session(user),
      "x-organization-id": org,
      "content-type": contentType,
    },
    body: body === undefined ? undefined : new Uint8Array(body),
  });

const remove = (user: string, org: string, on: App = app) =>
  on.request("/v2/org/logo", {
    method: "DELETE",
    headers: { authorization: session(user), "x-organization-id": org },
  });

/** The served path of a logo URL (the app is called without its origin). */
const pathOf = (url: string) => new URL(url).pathname;

const logoOf = (org: string) =>
  db.organizationLogo.findUnique({
    where: { organizationId: org },
    select: { mime: true, key: true },
  });

const auditOf = (org: string) =>
  db.auditLog.findMany({
    where: { organizationId: org, resource: "organization" },
    select: { action: true, userId: true, metadata: true },
    orderBy: { createdAt: "asc" },
  });

describe.skipIf(!PROOF_URL)("/v2/org/logo (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    ({ db } = await import("@onecli/db"));
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    initSessionEnforcer(async () => null);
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
    // The logo rows go with their organization (ON DELETE CASCADE).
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

  it("the owner sets a logo: audited, listed in /v2/me, served with no credential", async () => {
    const res = await put(OWNER, ORG_A, PNG);
    expect(res.status).toBe(200);
    const { logoUrl } = (await res.json()) as { logoUrl: string };
    const stored = await logoOf(ORG_A);
    expect(stored?.mime).toBe("image/png");
    expect(pathOf(logoUrl)).toBe(
      `/v2/organization-logos/${ORG_A}/${stored?.key}`,
    );
    expect(await auditOf(ORG_A)).toEqual([
      {
        action: "update",
        userId: OWNER,
        // Ids only: never the image, nor the key that serves it.
        metadata: { organizationId: ORG_A, field: "logo" },
      },
    ]);

    // Every member is given the URL; the other organization has none.
    const me = await app.request("/v2/me", {
      headers: { authorization: session(MEMBER) },
    });
    const { organizations } = (await me.json()) as {
      organizations: { id: string; logoUrl: string | null }[];
    };
    expect(organizations.find((o) => o.id === ORG_A)?.logoUrl).toBe(logoUrl);
    const other = await app.request("/v2/me", {
      headers: { authorization: session(OTHER) },
    });
    const otherOrgs = (await other.json()) as {
      organizations: { id: string; logoUrl: string | null }[];
    };
    expect(otherOrgs.organizations).toEqual([
      expect.objectContaining({ id: ORG_B, logoUrl: null }),
    ]);

    // No credential: the key in the path is the fence.
    const served = await app.request(pathOf(logoUrl));
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(Buffer.from(await served.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it("a new upload rotates the key: the old URL stops serving", async () => {
    const first = (await (await put(OWNER, ORG_A, PNG)).json()) as {
      logoUrl: string;
    };
    const second = (await (
      await put(OWNER, ORG_A, WEBP, "image/webp")
    ).json()) as { logoUrl: string };
    expect(second.logoUrl).not.toBe(first.logoUrl);
    expect((await app.request(pathOf(first.logoUrl))).status).toBe(404);
    const served = await app.request(pathOf(second.logoUrl));
    expect(served.headers.get("content-type")).toBe("image/webp");
  });

  it("the type is told by the bytes, never by the Content-Type", async () => {
    const res = await put(OWNER, ORG_A, PNG, "application/octet-stream");
    expect(res.status).toBe(200);
    expect((await logoOf(ORG_A))?.mime).toBe("image/png");
  });

  it("an admin and a member are refused 403, and nothing is stored", async () => {
    for (const user of [ADMIN, MEMBER]) {
      const res = await put(user, ORG_A, PNG);
      expect(res.status).toBe(403);
      expect(errorBodySchema.parse(await res.json()).error.code).toBe(
        "forbidden",
      );
      expect((await remove(user, ORG_A)).status).toBe(403);
    }
    expect(await logoOf(ORG_A)).toBeNull();
    expect(await auditOf(ORG_A)).toEqual([]);
  });

  it("on the default access check (every member reads as owner) an admin is still refused 403", async () => {
    const res = await put(ADMIN, ORG_A, PNG, "image/png", defaultApp);
    expect(res.status).toBe(403);
    expect(await logoOf(ORG_A)).toBeNull();
  });

  it("another organization's id is refused, and that org is untouched", async () => {
    expect((await put(OWNER, ORG_B, PNG)).status).toBe(FOREIGN_ORG_STATUS);
    expect((await remove(OWNER, ORG_B)).status).toBe(FOREIGN_ORG_STATUS);
    expect(await logoOf(ORG_B)).toBeNull();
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
    const res = await app.request("/v2/org/logo", {
      method: "PUT",
      headers: { authorization: `Bearer ${key}`, "content-type": "image/png" },
      body: new Uint8Array(PNG),
    });
    expect(res.status).toBe(403);
    expect(await logoOf(ORG_A)).toBeNull();
  });

  it("refuses an SVG, an empty body and one over 1 MB with 422, storing nothing", async () => {
    const huge = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
    const cases: [Buffer | undefined, string, string][] = [
      [SVG, "image/svg+xml", "unsupported_format"],
      [Buffer.from("not an image"), "image/png", "unsupported_format"],
      [undefined, "image/png", "empty"],
      [huge, "image/png", "too_large"],
    ];
    for (const [body, type, issue] of cases) {
      const res = await put(OWNER, ORG_A, body, type);
      expect(res.status).toBe(422);
      const error = errorBodySchema.parse(await res.json()).error;
      expect(error.code).toBe("validation_failed");
      expect(error.details.map((d) => d.issue)).toEqual([issue]);
    }
    expect(await logoOf(ORG_A)).toBeNull();
    expect(await auditOf(ORG_A)).toEqual([]);
  });

  it("the read is a 404 for a wrong key, another organization or a key of the wrong shape", async () => {
    const { logoUrl } = (await (await put(OWNER, ORG_A, PNG)).json()) as {
      logoUrl: string;
    };
    const key = pathOf(logoUrl).split("/").pop() ?? "";
    for (const path of [
      `/v2/organization-logos/${ORG_A}/${"0".repeat(32)}`,
      `/v2/organization-logos/${ORG_B}/${key}`,
      `/v2/organization-logos/${ORG_A}/${key.toUpperCase()}`,
      `/v2/organization-logos/${ORG_A}/not-a-key`,
    ]) {
      const res = await app.request(path);
      expect(res.status).toBe(404);
      expect(errorBodySchema.parse(await res.json()).error.code).toBe(
        "not_found",
      );
    }
  });

  it("the owner removes it: 204, audited, the URL stops serving, and again is still 204", async () => {
    const { logoUrl } = (await (await put(OWNER, ORG_A, PNG)).json()) as {
      logoUrl: string;
    };
    expect((await remove(OWNER, ORG_A)).status).toBe(204);
    expect(await logoOf(ORG_A)).toBeNull();
    expect((await app.request(pathOf(logoUrl))).status).toBe(404);
    expect((await remove(OWNER, ORG_A)).status).toBe(204);
    expect((await auditOf(ORG_A)).map((row) => row.action)).toEqual([
      "update",
      "delete",
      "delete",
    ]);
  });

  it("deleting the organization removes its logo", async () => {
    await put(OWNER, ORG_A, PNG);
    const res = await app.request("/v2/org", {
      method: "DELETE",
      headers: { authorization: session(OWNER), "x-organization-id": ORG_A },
    });
    expect(res.status).toBe(204);
    expect(await logoOf(ORG_A)).toBeNull();
  });
});
