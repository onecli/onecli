import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Local sign-in and the self-host default-workspace fallback: the public
// build's answers. Installed before any import.
await vi.hoisted(async () => {
  (await import("../../testing/build-capabilities")).installTestCapabilities(
    false,
  );
});

// Several people sign up here, so this runs as a build with a team, like
// onprem-session-provider.pg.test.ts. One person is proven elsewhere.
vi.mock("../../lib/build-features", () => ({
  buildFeaturesOn: () => true,
  markBuildFeaturesOn: () => undefined,
}));

import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * The first org-scoped call after a self-hosted sign-up, over real
 * PostgreSQL. Sign-up makes the user row only. Until this change the
 * organization, membership and vault were made by `GET /v1/auth/session`
 * alone, so a client that signed up and went straight to a `/v2` route got
 * 401 "Invalid API key or token." Session auth now runs the same sync for a
 * person with no organization.
 *
 * Env-gated like the other proof suites (see pg-proof.ts).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

const SECRET = "pg-proof-better-auth-secret-pg-proof-better-auth";
const BASE_URL = "http://127.0.0.1:10256";
const PASSWORD = "correct horse battery staple";
const RUN = Math.random().toString(36).slice(2, 10);
const emailOf = (who: string) => `firstcall-${who}-${RUN}@example.invalid`;

let db: Db;
let auth: ReturnType<typeof import("../../lib/better-auth").createOnpremAuth>;
let authenticateSession: typeof import("./session").authenticateSession;
const made: string[] = [];

const cleanup = async (email: string) => {
  const user = await db.user.findUnique({ where: { email } });
  if (!user) return;
  await db.session.deleteMany({ where: { userId: user.id } });
  await db.account.deleteMany({ where: { userId: user.id } });
  const memberships = await db.organizationMember.findMany({
    where: { userId: user.id },
    select: { organizationId: true },
  });
  const orgIds = memberships.map((m) => m.organizationId);
  await db.organizationMember.deleteMany({ where: { userId: user.id } });
  if (orgIds.length > 0) {
    await db.agent.deleteMany({
      where: { workspace: { organizationId: { in: orgIds } } },
    });
    await db.policyRuleV2.deleteMany({
      where: { workspace: { organizationId: { in: orgIds } } },
    });
    await db.workspace.deleteMany({
      where: { organizationId: { in: orgIds } },
    });
    await db.organization.deleteMany({ where: { id: { in: orgIds } } });
  }
  await db.user.delete({ where: { id: user.id } });
};

/** Sign up through the identity layer; the cookie a browser would hold. */
const signUp = async (who: string): Promise<string> => {
  const email = emailOf(who);
  made.push(email);
  const response = await auth.api.signUpEmail({
    body: { email, password: PASSWORD, name: who },
    asResponse: true,
  });
  expect(response.status).toBe(200);
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
};

const call = (cookie: string, headers: Record<string, string> = {}) =>
  new Request(`${BASE_URL}/v2/vaults`, { headers: { cookie, ...headers } });

const counts = async (email: string) => {
  const user = await db.user.findUniqueOrThrow({ where: { email } });
  const memberships = await db.organizationMember.findMany({
    where: { userId: user.id },
    select: { organizationId: true },
  });
  const orgIds = memberships.map((m) => m.organizationId);
  return {
    orgs: new Set(orgIds).size,
    memberships: memberships.length,
    workspaces: await db.workspace.count({
      where: { organizationId: { in: orgIds } },
    }),
  };
};

describe.skipIf(!PROOF_URL)(
  "the first /v2 call after a self-hosted sign-up",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.BETTER_AUTH_SECRET = SECRET;
      ({ db } = await import("@onecli/db"));
      const { ensureEditionDefaults } = await import("../../edition-defaults");
      ensureEditionDefaults();
      const { initSessionHooks } = await import("../../routes/auth-session");
      const { onpremSessionHooks } =
        await import("../../lib/onprem-session-hooks");
      initSessionHooks(onpremSessionHooks);
      const { createOnpremAuth } = await import("../../lib/better-auth");
      const { withoutLegacyLocalRow } =
        await import("../../testing/scoped-prisma");
      auth = createOnpremAuth({
        secret: SECRET,
        baseURL: BASE_URL,
        prisma: withoutLegacyLocalRow(db),
      });
      ({ authenticateSession } = await import("./session"));
      // What the server installs at boot: the cookie read through the
      // process-wide identity layer, on the same secret as `auth` above.
      const { initSession } = await import("../../providers/session");
      const { onpremSessionProvider } =
        await import("../../lib/onprem-session-provider");
      initSession(onpremSessionProvider);
    });

    afterAll(async () => {
      for (const email of made) await cleanup(email);
    });

    it("is signed in to the person's own new organization, with no session call first", async () => {
      const cookie = await signUp("solo");
      expect(await counts(emailOf("solo"))).toEqual({
        orgs: 0,
        memberships: 0,
        workspaces: 0,
      });

      const result = await authenticateSession(call(cookie), true);

      expect(result).toMatchObject({ scope: "session" });
      expect(await counts(emailOf("solo"))).toEqual({
        orgs: 1,
        memberships: 1,
        workspaces: 1,
      });
    });

    it("five first calls at once make one organization, one membership, one vault", async () => {
      const cookie = await signUp("race");
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          authenticateSession(call(cookie), true),
        ),
      );
      for (const r of results) expect(r).toMatchObject({ scope: "session" });
      expect(await counts(emailOf("race"))).toEqual({
        orgs: 1,
        memberships: 1,
        workspaces: 1,
      });
    });

    it("a later call makes nothing new", async () => {
      const cookie = await signUp("again");
      await authenticateSession(call(cookie), true);
      await authenticateSession(call(cookie), true);
      expect(await counts(emailOf("again"))).toEqual({
        orgs: 1,
        memberships: 1,
        workspaces: 1,
      });
    });

    it("a call that names a workspace or an organization provisions nothing", async () => {
      const cookie = await signUp("scoped");
      const scopes: Record<string, string>[] = [
        { "x-workspace-id": "not-theirs" },
        { "x-organization-id": "not-theirs" },
      ];
      for (const headers of scopes) {
        expect(
          await authenticateSession(call(cookie, headers), true),
        ).toBeNull();
      }
      expect(await counts(emailOf("scoped"))).toEqual({
        orgs: 0,
        memberships: 0,
        workspaces: 0,
      });
    });

    it("no session, no write", async () => {
      expect(
        await authenticateSession(new Request(`${BASE_URL}/v2/vaults`), true),
      ).toBeNull();
    });
  },
);
