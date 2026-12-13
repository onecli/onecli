import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";
import { oldKeyToken, seedOldKey } from "../testing/old-key.js";

/**
 * Two public outputs, on REAL PostgreSQL through the REAL HTTP stack (auth
 * middleware, key lookup, audit write):
 *
 *   1. `GET /v1/counts` answers exactly its four counts, fenced to the
 *      caller's workspace (`agentsWorkingInBackground` is gone: its only
 *      reader was the dashboard Overview).
 *   2. `GET /v1/user/api-key` and `POST /v1/user/api-key/regenerate` (the
 *      old API Key page and the CLI shared them) answer 410 to everyone and
 *      write nothing: no key is shown, made, changed or revoked, and no
 *      audit row is written. A caller with a live old key that reaches the
 *      request's workspace is told the key keeps working. Everyone else is
 *      told the route is gone. Which one is decided per person and per
 *      workspace, never across them.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

let db: Db;
let app: Awaited<ReturnType<typeof import("../app.js").createApiApp>>;

const P = "keycountsproof-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const WS = `${P}ws`;
const WS2 = `${P}ws2`;
const OTHER_WS = `${P}other-ws`;
const USER = `${P}user`;
const OTHER_USER = `${P}other-user`;
// Old keys, stored as their hash only. Each person has one that reaches
// their workspace. The organization key is seeded by the cases that use it.
const KEY = oldKeyToken("9b");
const OTHER_KEY = oldKeyToken("9c");
const ORG_KEY = oldKeyToken("d4", "organization");

let refuseOldKeyRoute: typeof import("../services/moved-key.js").refuseOldKeyRoute;
let KEY_MOVED_MESSAGE: string;
let KEY_ROUTE_GONE_MESSAGE: string;

/**
 * Whether the old key routes tell this person that their key of this
 * workspace still works: the service's own answer, as the routes give it.
 */
const hasMovedKey = async (
  userId: string,
  workspaceId: string,
): Promise<boolean> => {
  const message = await refuseOldKeyRoute(userId, workspaceId).catch(
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );
  expect([KEY_MOVED_MESSAGE, KEY_ROUTE_GONE_MESSAGE]).toContain(message);
  return message === KEY_MOVED_MESSAGE;
};

const auth = (key: string) => ({ authorization: `Bearer ${key}` });

/** An organization key's request that names a workspace. */
const authIn = (key: string, workspaceId: string) => ({
  ...auth(key),
  "x-workspace-id": workspaceId,
});

const readKey = (headers: Record<string, string>) =>
  app.request("/v1/user/api-key", { headers });

const replaceKey = (headers: Record<string, string>) =>
  app.request("/v1/user/api-key/regenerate", { method: "POST", headers });

/** The status, the message and the whole body as text. */
const answerOf = async (res: Response) => {
  const text = await res.text();
  const body: unknown = JSON.parse(text);
  const error =
    typeof body === "object" && body !== null && "error" in body
      ? body.error
      : undefined;
  const message =
    typeof error === "object" && error !== null && "message" in error
      ? error.message
      : error;
  return { status: res.status, message, text };
};

/** Every key row of both people, as stored. */
const keyRows = () =>
  db.managingKey.findMany({
    where: { userId: { in: [USER, OTHER_USER] } },
    orderBy: { id: "asc" },
    select: {
      id: true,
      userId: true,
      secretHash: true,
      revokedAt: true,
      legacyWorkspaceId: true,
    },
  });

const auditCount = () =>
  db.auditLog.count({ where: { userId: { in: [USER, OTHER_USER] } } });

describe.skipIf(!PROOF_URL)(
  "the old API key routes and counts (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      (await import("../testing/build-capabilities")).installTestCapabilities(
        false,
      );
      process.env.CREDENTIAL_PEPPER_SECRET = `${"pg-proof-pepper-".repeat(2)}keys`;
      ({ db } = await import("@onecli/db"));
      ({ refuseOldKeyRoute, KEY_MOVED_MESSAGE, KEY_ROUTE_GONE_MESSAGE } =
        await import("../services/moved-key.js"));
      const { createApiApp } = await import("../app.js");
      app = createApiApp({ getSession: async () => null });
    });

    beforeEach(async () => {
      await db.auditLog.deleteMany({
        where: { userId: { in: [USER, OTHER_USER] } },
      });
      await db.managingKey.deleteMany({
        where: { userId: { in: [USER, OTHER_USER] } },
      });
      await db.workspace.deleteMany({
        where: { id: { in: [WS, WS2, OTHER_WS] } },
      });
      await db.organizationMember.deleteMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      });
      await db.user.deleteMany({ where: { id: { in: [USER, OTHER_USER] } } });
      await db.organization.deleteMany({
        where: { id: { in: [ORG, OTHER_ORG] } },
      });

      for (const [org, user, ws, key] of [
        [ORG, USER, WS, KEY],
        [OTHER_ORG, OTHER_USER, OTHER_WS, OTHER_KEY],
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
          data: { id: ws, name: ws, organizationId: org },
        });
        await seedOldKey({
          key,
          userId: user,
          organizationId: org,
          workspaceId: ws,
        });
      }
      // Two live agent sessions in the caller's workspace and one that
      // ended, and a live one in the other tenant's. They go with their
      // workspace when it is deleted.
      for (const [id, org, ws, endedAt] of [
        [`${P}a1`, ORG, WS, null],
        [`${P}a2`, ORG, WS, null],
        [`${P}a3`, ORG, WS, new Date()],
        [`${P}b1`, OTHER_ORG, OTHER_WS, null],
      ] as const) {
        await db.agentSession.create({
          data: {
            id,
            organizationId: org,
            vaultId: ws,
            name: id,
            tokenId: `${id}-token`,
            secretHash: `${id}-hash`,
            startedVia: "dashboard",
            endedAt,
          },
        });
      }
    });

    afterAll(async () => {
      await db?.$disconnect();
    });

    /** The person's organization key, next to their workspace key. */
    const seedOrgKey = () =>
      seedOldKey({
        key: ORG_KEY,
        userId: USER,
        organizationId: ORG,
        workspaceId: null,
      });

    it("GET /v1/counts answers exactly its four counts, fenced to the caller's workspace", async () => {
      const res = await app.request("/v1/counts", { headers: auth(KEY) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual([
        "apps",
        "llms",
        "secrets",
        "sessions",
      ]);
      expect(body.sessions).toBe(2);
    });

    it("regenerate answers 410 and writes nothing", async () => {
      const before = await keyRows();
      expect(before).toHaveLength(2);

      const answer = await answerOf(await replaceKey(auth(KEY)));
      expect(answer.status).toBe(410);
      expect(answer.message).toBe(KEY_MOVED_MESSAGE);

      // No key row made, changed or revoked, for the caller or anyone else.
      expect(await keyRows()).toEqual(before);
      expect(before.every((row) => row.revokedAt === null)).toBe(true);
      // No audit row for a rotation that did not happen.
      expect(await auditCount()).toBe(0);
      // The caller's key still signs in.
      expect(
        (await app.request("/v1/user", { headers: auth(KEY) })).status,
      ).toBe(200);
    });

    it("an old key is not shown, and reading it makes no key", async () => {
      const before = await keyRows();

      const answer = await answerOf(await readKey(auth(KEY)));
      expect(answer.status).toBe(410);
      expect(answer.message).toBe(KEY_MOVED_MESSAGE);
      expect(answer.message).toContain("Settings > API keys");
      // No part of the key: not the whole of it, and no run of its body.
      expect(answer.text).not.toContain(KEY);
      expect(answer.text).not.toContain(KEY.slice(3, 11));
      expect(answer.text).not.toContain("apiKey");

      expect(await keyRows()).toEqual(before);
      expect(await auditCount()).toBe(0);
    });

    it("replacing an old key writes nothing and leaves it working", async () => {
      const { hashCredential } = await import("../lib/credentials.js");
      const res = await replaceKey(auth(KEY));
      expect(res.status).toBe(410);
      expect(JSON.stringify(await res.json())).not.toContain("apiKey");

      // No second key next to the hashed one, and no audit row for a
      // rotation that did not happen.
      expect(
        await db.managingKey.findMany({
          where: { userId: USER },
          select: { revokedAt: true, secretHash: true },
        }),
      ).toEqual([{ revokedAt: null, secretHash: hashCredential(KEY) }]);
      expect(await db.auditLog.count({ where: { userId: USER } })).toBe(0);
      expect(
        (await app.request("/v1/user", { headers: auth(KEY) })).status,
      ).toBe(200);
    });

    it("a revoked old key gets the route-gone answer, and nothing is written", async () => {
      // A revoked key cannot sign in, so the person asks with their
      // organization key and names the workspace the revoked key reached.
      await seedOrgKey();
      const asked = authIn(ORG_KEY, WS);
      // Control: while the workspace key is live, the answer says it works.
      expect((await answerOf(await readKey(asked))).message).toBe(
        KEY_MOVED_MESSAGE,
      );

      await db.managingKey.updateMany({
        where: { userId: USER, legacyWorkspaceId: WS },
        data: { revokedAt: new Date() },
      });
      expect(await hasMovedKey(USER, WS)).toBe(false);
      const before = await keyRows();

      for (const call of [readKey, replaceKey]) {
        const answer = await answerOf(await call(asked));
        expect(answer.status).toBe(410);
        expect(answer.message).toBe(KEY_ROUTE_GONE_MESSAGE);
        expect(answer.message).not.toContain("keeps working");
      }
      // The revoked key itself is refused before the route.
      expect((await readKey(auth(KEY))).status).toBe(401);

      expect(await keyRows()).toEqual(before);
      expect(await auditCount()).toBe(0);
    });

    it("an old key in one workspace does not answer for another", async () => {
      await db.workspace.create({
        data: { id: WS2, name: WS2, organizationId: ORG },
      });
      await seedOrgKey();
      expect(await hasMovedKey(USER, WS)).toBe(true);
      expect(await hasMovedKey(USER, WS2)).toBe(false);
      const before = await keyRows();

      for (const call of [readKey, replaceKey]) {
        // The workspace the key reaches.
        const reached = await answerOf(await call(auth(KEY)));
        expect(reached.status).toBe(410);
        expect(reached.message).toBe(KEY_MOVED_MESSAGE);
        // The same person's other workspace.
        const other = await answerOf(await call(authIn(ORG_KEY, WS2)));
        expect(other.status).toBe(410);
        expect(other.message).toBe(KEY_ROUTE_GONE_MESSAGE);
      }
      expect(await keyRows()).toEqual(before);
    });

    it("another person's old key says nothing about the caller's", async () => {
      // Each person's key reaches their own workspace only.
      expect(await hasMovedKey(USER, WS)).toBe(true);
      expect(await hasMovedKey(OTHER_USER, WS)).toBe(false);
      expect(await hasMovedKey(USER, OTHER_WS)).toBe(false);

      // With the caller's own key gone, the other person's live key does
      // not answer for them, in either workspace.
      await db.managingKey.deleteMany({ where: { userId: USER } });
      expect(await hasMovedKey(OTHER_USER, OTHER_WS)).toBe(true);
      expect(await hasMovedKey(USER, WS)).toBe(false);
      expect(await hasMovedKey(USER, OTHER_WS)).toBe(false);

      // The other tenant is answered for its own key, and never shown it.
      const answer = await answerOf(await readKey(auth(OTHER_KEY)));
      expect(answer.status).toBe(410);
      expect(answer.message).toBe(KEY_MOVED_MESSAGE);
      expect(answer.text).not.toContain(OTHER_KEY);
    });

    it("an old organization key never answers for a workspace", async () => {
      // Only the organization key: it reaches no one workspace.
      await db.managingKey.deleteMany({ where: { userId: USER } });
      await seedOrgKey();
      expect(
        await db.managingKey.findMany({
          where: { userId: USER },
          select: { legacyWorkspaceId: true, revokedAt: true },
        }),
      ).toEqual([{ legacyWorkspaceId: null, revokedAt: null }]);
      expect(await hasMovedKey(USER, WS)).toBe(false);
      expect(await hasMovedKey(USER, OTHER_WS)).toBe(false);
      for (const headers of [auth(ORG_KEY), authIn(ORG_KEY, WS)]) {
        const answer = await answerOf(await readKey(headers));
        expect(answer.status).toBe(410);
        expect(answer.message).toBe(KEY_ROUTE_GONE_MESSAGE);
      }

      // Control: a workspace key of the same person does answer for it.
      await seedOldKey({
        key: KEY,
        userId: USER,
        organizationId: ORG,
        workspaceId: WS,
      });
      expect(await hasMovedKey(USER, WS)).toBe(true);
      expect((await answerOf(await readKey(authIn(ORG_KEY, WS)))).message).toBe(
        KEY_MOVED_MESSAGE,
      );
      // And a request that names no workspace still gets the plain answer.
      expect((await answerOf(await readKey(auth(ORG_KEY)))).message).toBe(
        KEY_ROUTE_GONE_MESSAGE,
      );
    });
  },
);
