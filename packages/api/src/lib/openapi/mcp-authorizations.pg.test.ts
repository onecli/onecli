import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { SafeFetcher, SafeFetchResult } from "../safe-fetch.js";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";
import type { OrgRole } from "../../providers/types.js";
import { errorBodySchema } from "./errors.js";
import type {
  McpAuthorization,
  McpAuthorizationDecided,
} from "./mcp-authorizations.js";

/**
 * `/v2/mcp-authorizations/{id}` on REAL PostgreSQL through the real HTTP
 * stack: a chat app's request to connect, as the signed-in person who
 * decides on it reads and answers it.
 *
 *   - a signed-in person reads it and denies it with no organization named;
 *   - an approval names the organization of its vault, and is refused for a
 *     vault the person cannot use, an app that is off and another vault's
 *     address;
 *   - a key, a page of another origin and a caller with no sign-in decide
 *     nothing;
 *   - the session the app's code starts reads back as started by that app.
 *
 * The app's identity document is what the guarded fetch answers here.
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

// What each app's address answers. An address not here does not answer.
const network = vi.hoisted(() => ({
  documents: new Map<string, SafeFetchResult>(),
  fetch: vi.fn<SafeFetcher>(),
}));

vi.mock("../safe-fetch", () => ({ safeFetch: network.fetch }));

/** What the auth middleware answers for an org the caller is not in. */
const FOREIGN_ORG_STATUS = 401;

type Db = typeof import("@onecli/db").db;
type App = Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

let db: Db;
let app: App;
let mcp: typeof import("../../services/mcp-authorization-service.js");

const P = "v2mcpauthz-";
const ORG_A = `${P}org-a`;
const ORG_B = `${P}org-b`;
const ORGS = [ORG_A, ORG_B];
const ADMIN = `${P}admin`;
const MEMBER = `${P}member`;
const OTHER = `${P}other-owner`;
const USERS = [ADMIN, MEMBER, OTHER];
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const OTHER_VAULT = `${P}other-vault`;
const VAULTS = [VAULT, VAULT_2, OTHER_VAULT];
const KEY_A = `${P}key-a`;
const KEY_B = `${P}key-b`;
const VAULT_2_KEY = `${P}vault-2-key`;

const API = "https://api.v2mcpauthz.test";
const APP = "https://app.v2mcpauthz.test";
const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
// Every request of this suite returns to this host: its rows are found by it.
const RETURN = "https://return.v2mcpauthz.example/callback";
// The pair of RFC 7636, appendix B.
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

const session = (user: string) => `Bearer session-${user}`;

/** `user vault` pairs the access check refuses. */
const shut = new Set<string>();

let made = 0;
/** The client id of an app OneCLI does not know, new each call. */
const unknownApp = () => `https://app-${++made}.v2mcpauthz.example/id.json`;

const publish = (clientId: string, redirectUris = [RETURN]) =>
  network.documents.set(clientId, {
    ok: true,
    status: 200,
    body: JSON.stringify({ client_id: clientId, redirect_uris: redirectUris }),
  });

/** A request an app's browser redirect stored, by its id. */
const stored = async (
  changes: { clientId?: string; resourceVaultId?: string | null } = {},
) => {
  const answer = await mcp.storeMcpAuthorization(
    {
      clientId: CLAUDE,
      redirectUri: RETURN,
      state: "app-state-1",
      codeChallenge: CHALLENGE,
      resourceVaultId: null,
      ...changes,
    },
    "203.0.113.7",
  );
  if (!("id" in answer)) throw new Error("the request was not stored");
  return answer.id;
};

const read = (id: string, headers: Record<string, string>) =>
  app.request(`/v2/mcp-authorizations/${id}`, { headers });

const decide = (id: string, body: unknown, headers: Record<string, string>) =>
  app.request(`/v2/mcp-authorizations/${id}`, {
    method: "PATCH",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** The headers of a signed-in person, in an organization or in none. */
const as = (user: string, org?: string): Record<string, string> => ({
  authorization: session(user),
  ...(org ? { "x-organization-id": org } : {}),
});

const APPROVE = { decision: "approve", vaultId: VAULT, services: "all" };

/** The error of an answer, checked against the one `/v2` shape. */
const errorOf = async (res: Response) => {
  const { error } = errorBodySchema.parse(await res.json());
  return {
    status: res.status,
    code: error.code,
    issues: error.details.map((detail) => detail.issue),
  };
};

const rowOf = (id: string) => db.mcpAuthorization.findUnique({ where: { id } });

/** A managing key of the admin, made through the API. */
const manageKey = async () => {
  const res = await app.request("/v2/keys", {
    method: "POST",
    headers: { ...as(ADMIN, ORG_A), "content-type": "application/json" },
    body: JSON.stringify({ name: "k", permissions: ["manage", "approve"] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { key: string }).key;
};

const reset = async () => {
  await db.mcpAuthorization.deleteMany({
    where: { redirectUri: { contains: "v2mcpauthz" } },
  });
  await db.throttleCounter.deleteMany({
    where: { key: { startsWith: "mcp-authorize-from:" } },
  });
  await db.auditLog.deleteMany({
    where: {
      OR: [{ organizationId: { in: ORGS } }, { userId: { in: USERS } }],
    },
  });
  await db.agentSession.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.managingKey.deleteMany({ where: { userId: { in: USERS } } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.user.deleteMany({ where: { id: { in: USERS } } });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
};

describe.skipIf(!PROOF_URL)(
  "/v2/mcp-authorizations/{id} (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.CREDENTIAL_PEPPER_SECRET =
        "pg-proof-credential-pepper-0123456789ab";
      process.env.API_URL = API;
      process.env.APP_URL = APP;
      ({ db } = await import("@onecli/db"));
      mcp = await import("../../services/mcp-authorization-service.js");
      const { createApiApp } = await import("../../app.js");
      const { initSessionEnforcer } =
        await import("../../providers/session-enforcer.js");
      initSessionEnforcer(async () => null);
      // The stored role decides, as in a build with roles.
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
      app = createApiApp(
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
          hooks: {
            accessCheck: {
              roleOf,
              canUseVault: async (userId, vault) =>
                !shut.has(`${userId} ${vault.id}`) &&
                (await roleOf(userId, vault.organizationId)) !== null,
              anotherOwnerOf: async () => null,
              seesOrgRules: async () => false,
            },
          },
        },
      );
    });

    beforeEach(async () => {
      await reset();
      shut.clear();
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      for (const org of ORGS) {
        await db.organization.create({
          data: { id: org, name: `${org}-name`, slug: `${org}-slug` },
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
      await member(ORG_A, ADMIN, "owner");
      await member(ORG_A, MEMBER, "member");
      await member(ORG_B, OTHER, "owner");
      for (const [id, organizationId] of [
        [VAULT, ORG_A],
        [VAULT_2, ORG_A],
        [OTHER_VAULT, ORG_B],
      ] as const) {
        await db.workspace.create({
          data: {
            id,
            name: id,
            slug: id,
            organizationId,
            accessProfile: vaultAccessProfileCreate(organizationId),
          },
        });
      }
      for (const [id, workspaceId] of [
        [KEY_A, VAULT],
        [KEY_B, VAULT],
        [VAULT_2_KEY, VAULT_2],
      ] as const) {
        await db.secret.create({
          data: {
            id,
            name: id,
            type: "generic",
            encryptedValue: "stored-value-9d2c",
            hostPattern: `${id}.example.com`,
            scope: "workspace",
            workspaceId,
            organizationId: ORG_A,
          },
        });
      }
      network.documents.clear();
      network.fetch.mockReset().mockImplementation(
        async (url) =>
          network.documents.get(url) ?? {
            ok: false,
            reason: "Request failed or timed out",
          },
      );
      publish(CLAUDE);
    });

    afterAll(async () => {
      if (db) await reset();
      await db?.$disconnect();
    });

    describe("reading a request", () => {
      it("a signed-in person reads it, with no organization named", async () => {
        const id = await stored();
        const res = await read(id, as(MEMBER));
        expect(res.status).toBe(200);
        const body = (await res.json()) as McpAuthorization;
        expect(body).toEqual({
          id,
          app: { id: "claude", name: "Claude" },
          claimedName: null,
          returnHost: "return.v2mcpauthz.example",
          vaultId: null,
          expiresAt: (await rowOf(id))?.expiresAt.toISOString(),
        });
      });

      it("answers nothing the app sent that a person does not decide on", async () => {
        const id = await stored();
        const text = await (await read(id, as(MEMBER))).text();
        for (const kept of [CHALLENGE, "app-state-1", RETURN, CLAUDE]) {
          expect(text).not.toContain(kept);
        }
      });

      it("names the vault of a request to a vault's own address", async () => {
        const id = await stored({ resourceVaultId: VAULT });
        const body = (await (
          await read(id, as(MEMBER))
        ).json()) as McpAuthorization;
        expect(body.vaultId).toBe(VAULT);
      });

      it("a caller with no sign-in is refused, and no document is fetched", async () => {
        const id = await stored({ clientId: unknownApp() });
        expect((await read(id, {})).status).toBe(401);
        expect(network.fetch).not.toHaveBeenCalled();
      });

      it("a key is refused, even a manage key, and no document is fetched", async () => {
        const key = await manageKey();
        const id = await stored({ clientId: unknownApp() });
        const res = await read(id, { authorization: `Bearer ${key}` });
        expect(res.status).toBe(403);
        expect(network.fetch).not.toHaveBeenCalled();
      });

      it("a request that does not exist is not_found", async () => {
        expect(await errorOf(await read(`${P}no-such`, as(MEMBER)))).toEqual({
          status: 404,
          code: "not_found",
          issues: [],
        });
      });

      it("a decided request is not_found too", async () => {
        const id = await stored();
        await decide(id, APPROVE, as(ADMIN, ORG_A));
        expect((await read(id, as(ADMIN))).status).toBe(404);
      });

      it.each([
        ["an app whose address does not answer", "app_unreachable"],
        ["a return address the app does not list", "return_address_not_listed"],
      ])("%s is 422 with the reason %s", async (_what, issue) => {
        const clientId = unknownApp();
        if (issue === "return_address_not_listed") {
          publish(clientId, ["https://elsewhere.v2mcpauthz.example/callback"]);
        }
        const id = await stored({ clientId });
        expect(await errorOf(await read(id, as(MEMBER)))).toEqual({
          status: 422,
          code: "validation_failed",
          issues: [issue],
        });
      });

      it("an app whose document names another client id is 422 app_invalid", async () => {
        const clientId = unknownApp();
        network.documents.set(clientId, {
          ok: true,
          status: 200,
          body: JSON.stringify({ client_id: CLAUDE, redirect_uris: [RETURN] }),
        });
        const id = await stored({ clientId });
        expect(await errorOf(await read(id, as(MEMBER)))).toEqual({
          status: 422,
          code: "validation_failed",
          issues: ["app_invalid"],
        });
      });
    });

    describe("denying", () => {
      it("needs no organization: the request is gone and the app is told no", async () => {
        const id = await stored();
        const res = await decide(id, { decision: "deny" }, as(MEMBER));
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
        const { redirectTo } = (await res.json()) as McpAuthorizationDecided;
        const url = new URL(redirectTo);
        expect(`${url.origin}${url.pathname}`).toBe(RETURN);
        expect(Object.fromEntries(url.searchParams)).toEqual({
          error: "access_denied",
          state: "app-state-1",
          iss: API,
        });
        expect(await rowOf(id)).toBeNull();
      });

      it("works with an organization named too", async () => {
        const id = await stored();
        const res = await decide(id, { decision: "deny" }, as(MEMBER, ORG_A));
        expect(res.status).toBe(200);
        expect(await rowOf(id)).toBeNull();
      });

      it("takes nothing but the decision", async () => {
        const id = await stored();
        const res = await decide(
          id,
          { decision: "deny", vaultId: VAULT },
          as(MEMBER),
        );
        expect((await errorOf(res)).status).toBe(422);
        expect(await rowOf(id)).not.toBeNull();
      });
    });

    describe("approving", () => {
      it("answers where to send the browser, with a code, and is never stored by a cache", async () => {
        const id = await stored();
        const res = await decide(id, APPROVE, as(MEMBER, ORG_A));
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
        const { redirectTo } = (await res.json()) as McpAuthorizationDecided;
        const params = new URL(redirectTo).searchParams;
        expect([...params.keys()].sort()).toEqual(["code", "iss", "state"]);
        expect(params.get("iss")).toBe(API);
        expect(await rowOf(id)).toMatchObject({
          userId: MEMBER,
          organizationId: ORG_A,
          vaultId: VAULT,
          allServices: true,
        });
      });

      it("with no end named, the session is for 30 days", async () => {
        const id = await stored();
        const before = Date.now();
        await decide(id, APPROVE, as(MEMBER, ORG_A));
        const end = (await rowOf(id))?.sessionExpiresAt?.getTime() ?? 0;
        const days30 = 30 * 24 * 60 * 60 * 1000;
        expect(end).toBeGreaterThanOrEqual(before + days30);
        expect(end).toBeLessThanOrEqual(Date.now() + days30);
      });

      it("keeps the services and the end the person chose", async () => {
        const id = await stored();
        const res = await decide(
          id,
          { ...APPROVE, services: [KEY_B], noExpiry: true },
          as(MEMBER, ORG_A),
        );
        expect(res.status).toBe(200);
        expect(await rowOf(id)).toMatchObject({
          allServices: false,
          serviceIds: [KEY_B],
          sessionExpiresAt: null,
        });
      });

      it("without X-Organization-Id is refused, and decides nothing", async () => {
        const id = await stored();
        const res = await decide(id, APPROVE, as(MEMBER));
        expect(res.status).toBe(422);
        const { error } = errorBodySchema.parse(await res.json());
        expect(error.code).toBe("validation_failed");
        expect(error.message).toBe(
          "Name the vault's organization with X-Organization-Id.",
        );
        expect((await rowOf(id))?.approvedAt).toBeNull();
      });

      it("a key cannot approve or deny, even with manage and approve", async () => {
        const key = await manageKey();
        const id = await stored();
        for (const body of [APPROVE, { decision: "deny" }]) {
          const res = await decide(id, body, {
            authorization: `Bearer ${key}`,
          });
          expect(res.status).toBe(403);
        }
        expect(await rowOf(id)).toMatchObject({ approvedAt: null });
      });

      it("a caller with no sign-in decides nothing", async () => {
        const id = await stored();
        for (const body of [APPROVE, { decision: "deny" }]) {
          expect((await decide(id, body, {})).status).toBe(401);
        }
        expect(await rowOf(id)).toMatchObject({ approvedAt: null });
      });

      it("a page of another origin decides nothing, signed in or not", async () => {
        const id = await stored();
        for (const body of [APPROVE, { decision: "deny" }]) {
          const res = await decide(id, body, {
            ...as(MEMBER, ORG_A),
            origin: "https://elsewhere.example",
          });
          expect(await errorOf(res)).toEqual({
            status: 403,
            code: "forbidden",
            issues: [],
          });
        }
        expect(await rowOf(id)).toMatchObject({ approvedAt: null });
      });

      it("the dashboard's own origin decides", async () => {
        const id = await stored();
        const res = await decide(id, APPROVE, {
          ...as(MEMBER, ORG_A),
          origin: APP,
        });
        expect(res.status).toBe(200);
      });

      it("an organization the person is not in is refused", async () => {
        const id = await stored();
        const res = await decide(id, APPROVE, as(OTHER, ORG_A));
        expect(res.status).toBe(FOREIGN_ORG_STATUS);
        expect((await rowOf(id))?.approvedAt).toBeNull();
      });

      it("a vault of another organization is not_found", async () => {
        const id = await stored();
        const res = await decide(
          id,
          { ...APPROVE, vaultId: OTHER_VAULT },
          as(MEMBER, ORG_A),
        );
        expect(await errorOf(res)).toEqual({
          status: 404,
          code: "not_found",
          issues: [],
        });
        expect((await rowOf(id))?.approvedAt).toBeNull();
      });

      it("a vault of the organization the person cannot use is forbidden", async () => {
        shut.add(`${MEMBER} ${VAULT}`);
        const id = await stored();
        const res = await decide(id, APPROVE, as(MEMBER, ORG_A));
        expect((await errorOf(res)).status).toBe(403);
        expect((await rowOf(id))?.approvedAt).toBeNull();
      });

      it("an app the organization turned off is forbidden, with the reason mcp_app_off", async () => {
        const off = await app.request("/v2/org/mcp-apps/claude", {
          method: "PATCH",
          headers: { ...as(ADMIN, ORG_A), "content-type": "application/json" },
          body: JSON.stringify({ allowed: false }),
        });
        expect(off.status).toBe(200);
        const id = await stored();
        expect(
          await errorOf(await decide(id, APPROVE, as(MEMBER, ORG_A))),
        ).toEqual({ status: 403, code: "forbidden", issues: ["mcp_app_off"] });
        expect((await rowOf(id))?.approvedAt).toBeNull();
      });

      it("an app OneCLI does not know is forbidden until other apps are allowed", async () => {
        const clientId = unknownApp();
        publish(clientId);
        const id = await stored({ clientId });
        expect(
          (await errorOf(await decide(id, APPROVE, as(MEMBER, ORG_A)))).issues,
        ).toEqual(["mcp_app_off"]);
      });

      it("another vault than the address's own is 422 with the reason other_vault", async () => {
        const id = await stored({ resourceVaultId: VAULT_2 });
        expect(
          await errorOf(await decide(id, APPROVE, as(MEMBER, ORG_A))),
        ).toEqual({
          status: 422,
          code: "validation_failed",
          issues: ["other_vault"],
        });
        expect((await rowOf(id))?.approvedAt).toBeNull();
      });

      it("a service that is not the vault's is not_found", async () => {
        const id = await stored();
        const res = await decide(
          id,
          { ...APPROVE, services: [KEY_A, VAULT_2_KEY] },
          as(MEMBER, ORG_A),
        );
        expect((await errorOf(res)).status).toBe(404);
        expect((await rowOf(id))?.approvedAt).toBeNull();
      });

      it("approving twice is not_found the second time", async () => {
        const id = await stored();
        expect((await decide(id, APPROVE, as(MEMBER, ORG_A))).status).toBe(200);
        expect(
          await errorOf(await decide(id, APPROVE, as(ADMIN, ORG_A))),
        ).toEqual({ status: 404, code: "not_found", issues: [] });
        expect((await rowOf(id))?.userId).toBe(MEMBER);
      });

      it.each([
        ["no decision", { vaultId: VAULT, services: "all" }],
        ["a decision the route does not know", { decision: "maybe" }],
        ["no vault", { decision: "approve", services: "all" }],
        ["no services", { decision: "approve", vaultId: VAULT }],
        ["two ends", { ...APPROVE, expiresIn: 3600, noExpiry: true }],
        ["an end under five minutes", { ...APPROVE, expiresIn: 60 }],
        ["a field the route does not take", { ...APPROVE, name: "mine" }],
      ])("refuses a body with %s, and decides nothing", async (_what, body) => {
        const id = await stored();
        const res = await decide(id, body, as(MEMBER, ORG_A));
        expect(await errorOf(res)).toMatchObject({
          status: 422,
          code: "validation_failed",
        });
        expect((await rowOf(id))?.approvedAt).toBeNull();
      });
    });

    describe("the session the code starts", () => {
      /** The owner approves a request and the app trades its code. */
      const connected = async () => {
        const id = await stored();
        const res = await decide(
          id,
          { ...APPROVE, services: [KEY_A] },
          as(ADMIN, ORG_A),
        );
        const { redirectTo } = (await res.json()) as McpAuthorizationDecided;
        await mcp.redeemMcpAuthorizationCode({
          code: new URL(redirectTo).searchParams.get("code") ?? "",
          codeVerifier: VERIFIER,
          clientId: CLAUDE,
          redirectUri: null,
          resource: null,
        });
        const row = await rowOf(id);
        return row?.agentSessionId ?? "";
      };

      interface StartedBy {
        via: string;
        person: string | null;
        mcpApp: { id: string; name: string } | null;
      }

      it("reads back as started over MCP by the app, in the person's name", async () => {
        const sessionId = await connected();
        const res = await app.request(`/v2/agent-sessions/${sessionId}`, {
          headers: as(ADMIN, ORG_A),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          name: string;
          startedBy: StartedBy;
        };
        expect(body.name).toBe("Claude");
        expect(body.startedBy).toMatchObject({
          via: "mcp",
          person: ADMIN,
          mcpApp: { id: "claude", name: "Claude" },
        });
      });

      it("is listed with the app beside a session started by hand, which names none", async () => {
        const sessionId = await connected();
        const byHand = await app.request("/v2/agent-sessions", {
          method: "POST",
          headers: {
            ...as(ADMIN, ORG_A),
            "content-type": "application/json",
          },
          body: JSON.stringify({ vaultId: VAULT, services: "all" }),
        });
        expect(byHand.status).toBe(201);
        const res = await app.request(`/v2/agent-sessions?vault=${VAULT}`, {
          headers: as(ADMIN, ORG_A),
        });
        expect(res.status).toBe(200);
        const { data } = (await res.json()) as {
          data: { id: string; startedBy: StartedBy }[];
        };
        expect(data).toHaveLength(2);
        expect(
          data.map((row) => [row.id === sessionId, row.startedBy.mcpApp]),
        ).toEqual(
          expect.arrayContaining([
            [true, { id: "claude", name: "Claude" }],
            [false, null],
          ]),
        );
      });
    });
  },
);
