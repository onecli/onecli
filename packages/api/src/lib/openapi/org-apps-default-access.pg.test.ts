// No edition pin: it runs in both CI lanes. The app is given the default
// access check by name, the one a build without teams runs, so the law
// under test is the same in both.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "@hono/zod-openapi";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * `GET /v2/org/apps` with the default access check, on REAL PostgreSQL.
 *
 * The route asks for an admin. A build without teams has no admin to ask
 * for: the default access check reads every active member as the owner of
 * their own organization, so a plain member reads the list. What still
 * holds is the organization: a person reads the list of an organization
 * they are an active member of, and of no other.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "v2oanr-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const OWNER = `${P}owner`;
const MEMBER = `${P}member`;
const OUTSIDER = `${P}outsider`;
const USERS = [OWNER, MEMBER, OUTSIDER];
const OURS = "gitlab";
const THEIRS = "github";
/** Built at run time so the file holds no key-shaped literal. */
const made = (tag: string) => [P, tag, "0123456789abcdef"].join("-");
const OUR_CLIENT = made("our-client");
const THEIR_CLIENT = made("their-client");
const SEALED = made("sealed-text");

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

const listSchema = z.object({
  data: z.array(
    z.looseObject({ provider: z.string(), configured: z.boolean() }),
  ),
  nextCursor: z.null(),
});

const session = (user: string, org: string) => ({
  authorization: `Bearer s-${user}`,
  "x-organization-id": org,
});

/**
 * A sign-in that does not ride on the authorization header, as a browser's
 * cookie does. A bearer sent beside it must be judged on its own.
 */
const AMBIENT = "x-test-ambient-user";

const request = (headers: Record<string, string>) =>
  app.request("/v2/org/apps", { headers });

/** The apps a caller's list calls saved, and the answer as text. */
const saved = async (headers: Record<string, string>) => {
  const res = await request(headers);
  expect(res.status).toBe(200);
  const text = await res.text();
  const body = listSchema.parse(JSON.parse(text));
  return {
    text,
    providers: body.data
      .filter((row) => row.configured)
      .map((row) => row.provider),
  };
};

describe.skipIf(!PROOF_URL)(
  "/v2/org/apps with the default access check (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString(
        "base64",
      );
      // Test values, in parts so the file holds no key-shaped literal.
      process.env.OAUTH_STATE_SECRET = [
        "pg-proof-cursor-secret",
        "0123456789",
      ].join("-");
      process.env.CREDENTIAL_PEPPER_SECRET ??= [
        "pg-proof-credential-pepper",
        "0123456789ab",
      ].join("-");
      ({ db } = await import("@onecli/db"));
      const { createApiApp } = await import("../../app.js");
      const { initSessionEnforcer } =
        await import("../../providers/session-enforcer.js");
      const { ownerOfOwnOrganization } =
        await import("../../providers/access-check.js");
      initSessionEnforcer(async () => null);
      // The default check, named, so a lane that would install another one
      // runs this one. The app filter is the stand-in the sibling file uses.
      app = createApiApp(
        {
          getSession: async (incoming) => {
            const user =
              incoming.headers.get(AMBIENT) ??
              (incoming.headers.get("authorization") ?? "").replace(
                "Bearer s-",
                "",
              );
            return USERS.includes(user)
              ? { id: `${user}-auth`, email: `${user}@example.com` }
              : null;
          },
        },
        {
          accessCheck: ownerOfOwnOrganization,
          hooks: { appFilter: { getAvailableProviders: async () => null } },
        },
      );
    }, 120_000);

    const clean = async () => {
      const organizationId = { in: [ORG, OTHER_ORG] };
      await db.auditLog.deleteMany({
        where: { OR: [{ organizationId }, { userId: { in: USERS } }] },
      });
      await db.appConfig.deleteMany({ where: { organizationId } });
      await db.managingKey.deleteMany({ where: { userId: { in: USERS } } });
      await db.organizationMember.deleteMany({ where: { organizationId } });
      await db.user.deleteMany({ where: { id: { in: USERS } } });
      await db.organization.deleteMany({ where: { id: organizationId } });
    };

    beforeEach(async () => {
      await clean();
      for (const org of [ORG, OTHER_ORG]) {
        await db.organization.create({
          data: { id: org, name: org, slug: `${org}-slug` },
        });
      }
      for (const { user, org, role } of [
        { user: OWNER, org: ORG, role: "owner" },
        { user: MEMBER, org: ORG, role: "member" },
        { user: OUTSIDER, org: OTHER_ORG, role: "owner" },
      ]) {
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
            role,
          },
        });
      }
      for (const { org, provider, clientId } of [
        { org: ORG, provider: OURS, clientId: OUR_CLIENT },
        { org: OTHER_ORG, provider: THEIRS, clientId: THEIR_CLIENT },
      ]) {
        await db.appConfig.create({
          data: {
            scope: "organization",
            organizationId: org,
            provider,
            enabled: true,
            settings: { clientId },
            credentials: SEALED,
          },
        });
      }
    });

    afterAll(async () => {
      if (db) await clean();
      await db?.$disconnect();
    });

    it("the access check in use is the default one", async () => {
      const { getAccessCheck, ownerOfOwnOrganization } =
        await import("../../providers/access-check.js");
      expect(getAccessCheck()).toBe(ownerOfOwnOrganization);
      // It gives a plain member the standing the route asks for.
      expect(await getAccessCheck().roleOf(MEMBER, ORG)).toBe("owner");
      expect(await getAccessCheck().roleOf(OUTSIDER, ORG)).toBeNull();
    });

    it("a plain member reads the list of their own organization", async () => {
      const member = await saved(session(MEMBER, ORG));
      expect(member.providers).toEqual([OURS]);
      // The same answer the owner gets, and no saved setting in either.
      const owner = await saved(session(OWNER, ORG));
      expect(owner.providers).toEqual([OURS]);
      for (const text of [member.text, owner.text]) {
        expect(text).not.toContain(OUR_CLIENT);
        expect(text).not.toContain(THEIR_CLIENT);
        expect(text).not.toContain(SEALED);
      }
    });

    it("a member of another organization does not read the list", async () => {
      const res = await request(session(OUTSIDER, ORG));
      expect(res.status).toBe(401);
      const text = await res.text();
      expect(text).not.toContain("configured");
      expect(text).not.toContain(OURS);
      // Their own organization's list is theirs, and holds none of ours.
      const own = await saved(session(OUTSIDER, OTHER_ORG));
      expect(own.providers).toEqual([THEIRS]);
    });

    it("a key reads its own organization's list, whatever organization the request names", async () => {
      const { createManagingKey } =
        await import("../../services/managing-key-service.js");
      const key = await createManagingKey({
        organizationId: OTHER_ORG,
        userId: OUTSIDER,
        name: "outsider",
        permissions: ["manage"],
        expiresAt: null,
        createdVia: "api",
      });
      const bearer = { authorization: `Bearer ${key.token}` };
      const tries: Record<string, string>[] = [
        bearer,
        { ...bearer, "x-organization-id": ORG },
      ];
      for (const headers of tries) {
        expect((await saved(headers)).providers).toEqual([THEIRS]);
      }
    });

    it("an agent's credential does not read the list, even beside a signed-in owner", async () => {
      const { makeCredential } = await import("../credentials.js");
      const ambient = { [AMBIENT]: OWNER, "x-organization-id": ORG };
      // The owner's own sign-in reads the list this way.
      expect((await saved(ambient)).providers).toEqual([OURS]);
      // An agent's credential beside it is judged on its own, and refused.
      const beside = await request({
        ...ambient,
        authorization: `Bearer ${makeCredential("agent").token}`,
      });
      expect(beside.status).toBe(401);
      expect(await beside.text()).not.toContain("configured");
      // The older shape of an agent's token, on its own, is no sign-in.
      const older = await request({
        authorization: `Bearer aoc_${made("agent-token")}`,
        "x-organization-id": ORG,
      });
      expect(older.status).toBe(401);
      expect(await older.text()).not.toContain("configured");
    });

    it("a suspended member does not read the list", async () => {
      await db.organizationMember.updateMany({
        where: { organizationId: ORG, userId: MEMBER },
        data: { status: "suspended" },
      });
      const res = await request(session(MEMBER, ORG));
      expect(res.status).not.toBe(200);
      expect(await res.text()).not.toContain("configured");
    });
  },
);
