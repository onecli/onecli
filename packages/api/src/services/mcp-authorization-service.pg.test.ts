import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { SafeFetcher, SafeFetchResult } from "../lib/safe-fetch.js";
import { doorFlushScopes } from "../testing/door-flush-scopes.js";
import { whileRefusingAuditRows } from "../testing/pg-refuse-audit-rows.js";
import { proofDatabaseUrl } from "../testing/pg-proof.js";
import type { PersonSessionCaller } from "./agent-session-service.js";
import type {
  McpApproval,
  McpAuthorizationRequest,
  McpCodeTrade,
} from "./mcp-authorization-service.js";

/**
 * A chat app's sign-in over MCP on REAL PostgreSQL: the request stored, shown
 * to a person, approved or denied, and its code traded once for the token of
 * a new agent session.
 *
 * Another organization holds a vault, a key and a member in every test, so
 * each fence is proved against rows that exist. The app's identity document
 * is what the guarded fetch answers here: nothing leaves the machine.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

// What each app's address answers. An address not here does not answer.
const network = vi.hoisted(() => ({
  documents: new Map<string, SafeFetchResult>(),
  fetch: vi.fn<SafeFetcher>(),
}));

vi.mock("../lib/safe-fetch", () => ({ safeFetch: network.fetch }));

type Db = typeof import("@onecli/db").db;

const P = "mcpauth-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}org-2`;
const ORGS = [ORG, OTHER_ORG];
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const OTHER_VAULT = `${P}other-vault`;
const VAULTS = [VAULT, VAULT_2, OTHER_VAULT];
const USER = `${P}user`;
const MATE = `${P}mate`;
const OTHER_USER = `${P}other-user`;
const USERS = [USER, MATE, OTHER_USER];
const KEY_A = `${P}key-a`;
const KEY_B = `${P}key-b`;
const VAULT_2_KEY = `${P}vault-2-key`;
const OTHER_KEY = `${P}other-key`;
const NOW = new Date("2026-12-23T12:00:00Z");
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const after = (ms: number) => new Date(NOW.getTime() + ms);

const MCP = "https://api.mcpauthproof.test";
const GATEWAY = "http://gateway.mcpauthproof.test";
const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
// Every request of this suite returns to this host: its rows are found by it.
const RETURN = "https://return.mcpauthproof.example/callback";
const ADDRESS = "203.0.113.7";

// The pair of RFC 7636, appendix B, and a verifier that is not its secret.
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const WRONG_VERIFIER = "x".repeat(43);

const OVER =
  "This sign-in request is over. Go back to the app and connect again.";

let db: Db;
let mcp: typeof import("./mcp-authorization-service.js");
let apps: typeof import("./mcp-app-service.js");
let sessions: typeof import("./agent-session-service.js");
let auth: typeof import("./agent-session-auth.js");
let providers: typeof import("../providers/index.js");
let accessCheck: typeof import("../providers/access-check.js");
let errors: typeof import("./errors.js");

/** `user vault` pairs the access check refuses, beside its own rule. */
const shut = new Set<string>();

/** What the gateway was told to flush since the test began. */
let flushed: string[] = [];

const person = (userId = USER, organizationId = ORG): PersonSessionCaller => ({
  userId,
  userEmail: `${userId}@x.test`,
  organizationId,
});

/** Publishes an app's identity document at its client id. */
const publish = (
  clientId: string,
  document: { redirect_uris?: string[]; client_name?: string } = {},
) =>
  network.documents.set(clientId, {
    ok: true,
    status: 200,
    body: JSON.stringify({
      client_id: clientId,
      redirect_uris: [RETURN],
      ...document,
    }),
  });

let made = 0;
/** The client id of an app OneCLI does not know. A new one each call: the
 *  process keeps a document it read, by client id. */
const unknownApp = () => `https://app-${++made}.mcpauthproof.example/id.json`;

const request = (
  changes: Partial<McpAuthorizationRequest> = {},
): McpAuthorizationRequest => ({
  clientId: CLAUDE,
  redirectUri: RETURN,
  state: "app-state-1",
  codeChallenge: CHALLENGE,
  resourceVaultId: null,
  ...changes,
});

/** Stores a request, as the app's browser redirect does, and answers its id. */
const stored = async (
  changes: Partial<McpAuthorizationRequest> = {},
  now = NOW,
) => {
  const answer = await mcp.storeMcpAuthorization(
    request(changes),
    ADDRESS,
    now,
  );
  if (!("id" in answer)) throw new Error("the request was not stored");
  return answer.id;
};

/** A request a person approved, and the code its answer carried. */
const approved = async (
  approval: Partial<McpApproval> = {},
  changes: Partial<McpAuthorizationRequest> = {},
  caller = person(),
) => {
  const id = await stored(changes);
  const { redirectTo } = await mcp.approveMcpAuthorization(
    caller,
    id,
    { vaultId: VAULT, services: "all", ...approval },
    NOW,
  );
  const code = new URL(redirectTo).searchParams.get("code");
  if (!code) throw new Error("the answer carried no code");
  return { id, code, redirectTo };
};

const trade = (code: string, changes: Partial<McpCodeTrade> = {}) =>
  mcp.redeemMcpAuthorizationCode(
    {
      code,
      codeVerifier: VERIFIER,
      clientId: CLAUDE,
      redirectUri: null,
      resource: null,
      ...changes,
    },
    after(30 * SECOND),
  );

/** How a service call was refused: its code and the reasons it carries. */
const refusalOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (err) {
    if (err instanceof errors.ServiceError) {
      return {
        code: err.code,
        issues: err.details.map((detail) => detail.issue),
      };
    }
    throw err;
  }
  throw new Error("the call was not refused");
};

/** How a trade was refused: the OAuth error and its sentence. */
const tradeRefusalOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (err) {
    if (err instanceof mcp.McpGrantRefused) {
      return { error: err.error, message: err.message };
    }
    throw err;
  }
  throw new Error("the code was traded");
};

const CODE_REFUSED = {
  error: "invalid_grant",
  message:
    "The code is not valid, was used already, or ran out. Connect again.",
};

const rowOf = (id: string) => db.mcpAuthorization.findUnique({ where: { id } });

const sessionsOf = (organizationId = ORG) =>
  db.agentSession.findMany({
    where: { organizationId },
    select: {
      id: true,
      name: true,
      vaultId: true,
      startedVia: true,
      startedByUserId: true,
      startedByMcpClient: true,
      expiresAt: true,
      endedAt: true,
      tokenId: true,
      secretHash: true,
    },
    orderBy: { createdAt: "asc" },
  });

const auditRows = (organizationId = ORG) =>
  db.auditLog.findMany({
    where: { organizationId },
    select: {
      action: true,
      resource: true,
      source: true,
      userId: true,
      workspaceId: true,
      metadata: true,
    },
    orderBy: { createdAt: "asc" },
  });

const countersOf = () =>
  db.throttleCounter.count({
    where: { key: { startsWith: "mcp-authorize-from:" } },
  });

const reset = async () => {
  await db.mcpAuthorization.deleteMany({
    where: { redirectUri: { contains: "mcpauthproof" } },
  });
  await db.throttleCounter.deleteMany({
    where: { key: { startsWith: "mcp-authorize-from:" } },
  });
  await db.auditLog.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.agentSession.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  await db.user.deleteMany({ where: { id: { in: USERS } } });
};

describe.skipIf(!PROOF_URL)("a chat app's sign-in (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    process.env.API_URL = MCP;
    // The gateway's door for the api. The flush is recorded, not sent.
    process.env.GATEWAY_INTERNAL_URL = GATEWAY;
    process.env.GATEWAY_INTERNAL_SECRET = [
      "pg-proof-gateway-door",
      "0123456789abcdef",
    ].join("-");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input) === `${GATEWAY}/internal/cache/invalidate`) {
          flushed.push(...doorFlushScopes(init?.body));
        }
        return new Response("{}", { status: 200 });
      }),
    );
    ({ db } = await import("@onecli/db"));
    mcp = await import("./mcp-authorization-service.js");
    apps = await import("./mcp-app-service.js");
    sessions = await import("./agent-session-service.js");
    auth = await import("./agent-session-auth.js");
    providers = await import("../providers/index.js");
    accessCheck = await import("../providers/access-check.js");
    errors = await import("./errors.js");
    await reset();
  });

  afterAll(async () => {
    providers?.initResourceHooks(null);
    accessCheck?.initAccessCheck(null);
    if (db) await reset();
    vi.unstubAllGlobals();
    await db?.$disconnect();
  });

  beforeEach(async () => {
    providers.initResourceHooks(null);
    // Every member can use every vault of their organization, but for the
    // pairs a test shuts.
    shut.clear();
    const everyMember = accessCheck.ownerOfOwnOrganization;
    accessCheck.initAccessCheck({
      roleOf: everyMember.roleOf,
      anotherOwnerOf: everyMember.anotherOwnerOf,
      seesOrgRules: everyMember.seesOrgRules,
      canUseVault: async (userId, vault) =>
        !shut.has(`${userId} ${vault.id}`) &&
        (await everyMember.canUseVault(userId, vault)),
    });
    await reset();
    const { vaultAccessProfileCreate } =
      await import("./access-profile-service.js");
    for (const id of USERS) {
      await db.user.create({
        data: { id, email: `${id}@x.test`, externalAuthId: id, name: id },
      });
    }
    for (const id of ORGS) {
      await db.organization.create({ data: { id, name: id, slug: id } });
    }
    for (const [organizationId, userId] of [
      [ORG, USER],
      [ORG, MATE],
      [OTHER_ORG, OTHER_USER],
    ] as const) {
      await db.organizationMember.create({
        data: {
          organizationId,
          userId,
          userEmail: `${userId}@x.test`,
          role: "owner",
        },
      });
    }
    for (const [id, organizationId] of [
      [VAULT, ORG],
      [VAULT_2, ORG],
      [OTHER_VAULT, OTHER_ORG],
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
    for (const [id, workspaceId, organizationId] of [
      [KEY_A, VAULT, ORG],
      [KEY_B, VAULT, ORG],
      [VAULT_2_KEY, VAULT_2, ORG],
      [OTHER_KEY, OTHER_VAULT, OTHER_ORG],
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
          organizationId,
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
    publish(CLAUDE, { client_name: "Claude, it says" });
    flushed = [];
  });

  describe("storing a request", () => {
    it("keeps what the app sent for 30 minutes, with nothing decided", async () => {
      const id = await stored({ resourceVaultId: VAULT });
      expect(await rowOf(id)).toMatchObject({
        clientId: CLAUDE,
        redirectUri: RETURN,
        state: "app-state-1",
        codeChallenge: CHALLENGE,
        resourceVaultId: VAULT,
        expiresAt: after(30 * MINUTE),
        approvedAt: null,
        userId: null,
        organizationId: null,
        vaultId: null,
        codeHash: null,
        codeExpiresAt: null,
        redeemedAt: null,
        agentSessionId: null,
      });
    });

    it("reads no identity document: nothing is fetched for a caller nobody knows", async () => {
      await stored({ clientId: unknownApp() });
      expect(network.fetch).not.toHaveBeenCalled();
    });

    it("takes 120 from one address in an hour, then says how long to wait", async () => {
      for (let n = 0; n < 120; n += 1) await stored();
      const before = await db.mcpAuthorization.count({
        where: { redirectUri: RETURN },
      });
      expect(
        await mcp.storeMcpAuthorization(request(), ADDRESS, after(10 * MINUTE)),
      ).toEqual({ retryAfterSeconds: 50 * 60 });
      // The refused one stored nothing.
      expect(
        await db.mcpAuthorization.count({ where: { redirectUri: RETURN } }),
      ).toBe(before);
      // Another address is not held by it.
      expect(
        await mcp.storeMcpAuthorization(
          request(),
          "203.0.113.8",
          after(10 * MINUTE),
        ),
      ).toHaveProperty("id");
      // When the hour is over the address is taken again.
      expect(
        await mcp.storeMcpAuthorization(request(), ADDRESS, after(HOUR)),
      ).toHaveProperty("id");
    });

    it("counts the addresses of one IPv6 /64 as one", async () => {
      for (let n = 0; n < 120; n += 1) {
        await mcp.storeMcpAuthorization(
          request(),
          `2001:db8:1:2::${(n + 1).toString(16)}`,
          NOW,
        );
      }
      expect(
        await mcp.storeMcpAuthorization(request(), "2001:db8:1:2:ffff::1", NOW),
      ).toEqual({ retryAfterSeconds: 60 * 60 });
      expect(
        await mcp.storeMcpAuthorization(request(), "2001:db8:1:3::1", NOW),
      ).toHaveProperty("id");
    });

    it("never stores the address it counts by", async () => {
      await stored();
      const counters = await db.throttleCounter.findMany({
        where: { key: { startsWith: "mcp-authorize-from:" } },
      });
      expect(counters).toHaveLength(1);
      expect(JSON.stringify(counters)).not.toContain(ADDRESS);
    });
  });

  describe("showing a request", () => {
    it("shows an app OneCLI knows under our own name, never the one it claims", async () => {
      const id = await stored();
      expect(await mcp.getMcpAuthorization(id, NOW)).toEqual({
        id,
        app: { id: "claude", name: "Claude" },
        claimedName: null,
        returnHost: "return.mcpauthproof.example",
        vaultId: null,
        expiresAt: after(30 * MINUTE),
      });
    });

    it("shows any other app by its host, with the name it claims beside it", async () => {
      const clientId = unknownApp();
      publish(clientId, { client_name: "Totally Claude" });
      const id = await stored({ clientId });
      expect(await mcp.getMcpAuthorization(id, NOW)).toMatchObject({
        app: { id: "other", name: new URL(clientId).host },
        claimedName: "Totally Claude",
      });
    });

    it("names the one vault a request to a vault's address is for", async () => {
      const id = await stored({ resourceVaultId: VAULT });
      expect((await mcp.getMcpAuthorization(id, NOW)).vaultId).toBe(VAULT);
    });

    it("is shown until its time runs out, and not at that moment", async () => {
      const id = await stored();
      const last = after(30 * MINUTE - 1);
      expect((await mcp.getMcpAuthorization(id, last)).id).toBe(id);
      await expect(
        mcp.getMcpAuthorization(id, after(30 * MINUTE)),
      ).rejects.toThrow(OVER);
    });

    it("answers a request that never existed, ran out or was decided the same way", async () => {
      const ranOut = await stored();
      const decided = (await approved()).id;
      const answers = await Promise.all([
        refusalOf(mcp.getMcpAuthorization(`${P}no-such-request`, NOW)),
        refusalOf(mcp.getMcpAuthorization(ranOut, after(HOUR))),
        refusalOf(mcp.getMcpAuthorization(decided, NOW)),
      ]);
      expect(answers).toEqual(Array(3).fill({ code: "NOT_FOUND", issues: [] }));
      await expect(mcp.getMcpAuthorization(decided, NOW)).rejects.toThrow(OVER);
    });

    it("fetches nothing for a request that does not exist", async () => {
      await refusalOf(mcp.getMcpAuthorization(`${P}no-such-request`, NOW));
      expect(network.fetch).not.toHaveBeenCalled();
    });

    it("refuses an app whose address does not answer", async () => {
      const id = await stored({ clientId: unknownApp() });
      expect(await refusalOf(mcp.getMcpAuthorization(id, NOW))).toEqual({
        code: "UNPROCESSABLE",
        issues: ["app_unreachable"],
      });
    });

    it("refuses an app whose document names another client id", async () => {
      const clientId = unknownApp();
      network.documents.set(clientId, {
        ok: true,
        status: 200,
        body: JSON.stringify({ client_id: CLAUDE, redirect_uris: [RETURN] }),
      });
      const id = await stored({ clientId });
      expect(await refusalOf(mcp.getMcpAuthorization(id, NOW))).toEqual({
        code: "UNPROCESSABLE",
        issues: ["app_invalid"],
      });
    });

    it("refuses a request whose return address the app does not list", async () => {
      const clientId = unknownApp();
      publish(clientId, {
        redirect_uris: ["https://elsewhere.mcpauthproof.example/callback"],
      });
      const id = await stored({ clientId });
      expect(await refusalOf(mcp.getMcpAuthorization(id, NOW))).toEqual({
        code: "UNPROCESSABLE",
        issues: ["return_address_not_listed"],
      });
    });

    it("reads the document from the app's own client id", async () => {
      const clientId = unknownApp();
      publish(clientId);
      const id = await stored({ clientId });
      await mcp.getMcpAuthorization(id, NOW);
      expect(network.fetch.mock.calls).toEqual([[clientId]]);
    });
  });

  describe("approving", () => {
    it("sends the browser back to the app with a code, its state and this server's name", async () => {
      const { redirectTo, code } = await approved();
      const url = new URL(redirectTo);
      expect(`${url.origin}${url.pathname}`).toBe(RETURN);
      expect([...url.searchParams.entries()].sort()).toEqual(
        [
          ["code", code],
          ["iss", MCP],
          ["state", "app-state-1"],
        ].sort(),
      );
    });

    it("stores the decision and the code's hash, never the code", async () => {
      const { id, code } = await approved({ services: [KEY_A] });
      const row = await rowOf(id);
      expect(row).toMatchObject({
        approvedAt: NOW,
        userId: USER,
        organizationId: ORG,
        vaultId: VAULT,
        allServices: false,
        serviceIds: [KEY_A],
        codeExpiresAt: after(60 * SECOND),
        redeemedAt: null,
        agentSessionId: null,
      });
      expect(row?.codeHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(row)).not.toContain(code);
    });

    it("starts nothing by itself: no session and no audit row", async () => {
      await approved();
      expect(await sessionsOf()).toEqual([]);
      expect(await auditRows()).toEqual([]);
    });

    it("a session with no end named is for 30 days", async () => {
      const { id } = await approved();
      expect((await rowOf(id))?.sessionExpiresAt).toEqual(after(30 * DAY));
    });

    it("keeps the end the person chose", async () => {
      const { id } = await approved({ end: { in: 60 * 60 } });
      expect((await rowOf(id))?.sessionExpiresAt).toEqual(after(HOUR));
    });

    it("keeps no end for a session that only a person ends", async () => {
      const { id } = await approved({ end: { never: true } });
      expect(await rowOf(id)).toMatchObject({
        approvedAt: NOW,
        sessionExpiresAt: null,
      });
    });

    it("keeps all services as all, not as today's list", async () => {
      const { id } = await approved({ services: "all" });
      expect(await rowOf(id)).toMatchObject({
        allServices: true,
        serviceIds: [],
      });
    });

    it("sends no state back when the app sent none", async () => {
      const { redirectTo } = await approved({}, { state: null });
      expect(new URL(redirectTo).searchParams.has("state")).toBe(false);
    });

    it("sends the app's state back exactly as it came", async () => {
      const state = "a b&c=d#e%20/é";
      const { redirectTo } = await approved({}, { state });
      expect(new URL(redirectTo).searchParams.get("state")).toBe(state);
    });

    it("keeps what the return address already had in its query", async () => {
      const clientId = unknownApp();
      const redirectUri = `${RETURN}?tenant=7`;
      publish(clientId, { redirect_uris: [redirectUri] });
      await db.organization.update({
        where: { id: ORG },
        data: { mcpAppsOff: [] },
      });
      const { redirectTo } = await approved({}, { clientId, redirectUri });
      expect(new URL(redirectTo).searchParams.get("tenant")).toBe("7");
    });

    it("approves a request to a vault's address for that vault", async () => {
      const { id } = await approved(
        { vaultId: VAULT_2 },
        { resourceVaultId: VAULT_2 },
      );
      expect((await rowOf(id))?.vaultId).toBe(VAULT_2);
    });

    it("refuses another vault than the one whose address the app connected to", async () => {
      const id = await stored({ resourceVaultId: VAULT_2 });
      expect(
        await refusalOf(
          mcp.approveMcpAuthorization(
            person(),
            id,
            { vaultId: VAULT, services: "all" },
            NOW,
          ),
        ),
      ).toEqual({ code: "UNPROCESSABLE", issues: ["other_vault"] });
      expect((await rowOf(id))?.approvedAt).toBeNull();
    });

    it("answers a vault of another organization as not found", async () => {
      const id = await stored();
      expect(
        await refusalOf(
          mcp.approveMcpAuthorization(
            person(),
            id,
            { vaultId: OTHER_VAULT, services: "all" },
            NOW,
          ),
        ),
      ).toEqual({ code: "NOT_FOUND", issues: [] });
      expect((await rowOf(id))?.approvedAt).toBeNull();
    });

    it("refuses a vault of the organization the person cannot use", async () => {
      shut.add(`${MATE} ${VAULT}`);
      const id = await stored();
      expect(
        (
          await refusalOf(
            mcp.approveMcpAuthorization(
              person(MATE),
              id,
              { vaultId: VAULT, services: "all" },
              NOW,
            ),
          )
        ).code,
      ).toBe("FORBIDDEN");
      expect((await rowOf(id))?.approvedAt).toBeNull();
    });

    it.each([
      ["of another vault", VAULT_2_KEY],
      ["of another organization", OTHER_KEY],
      ["that does not exist", `${P}no-such-key`],
    ])(
      "answers a service %s as not found, and decides nothing",
      async (_what, serviceId) => {
        const id = await stored();
        expect(
          (
            await refusalOf(
              mcp.approveMcpAuthorization(
                person(),
                id,
                { vaultId: VAULT, services: [KEY_A, serviceId] },
                NOW,
              ),
            )
          ).code,
        ).toBe("NOT_FOUND");
        expect((await rowOf(id))?.approvedAt).toBeNull();
      },
    );

    it("refuses an app the organization turned off, and decides nothing", async () => {
      await apps.setMcpAppAllowed(person(), "claude", false, NOW);
      const id = await stored();
      expect(
        await refusalOf(
          mcp.approveMcpAuthorization(
            person(),
            id,
            { vaultId: VAULT, services: "all" },
            NOW,
          ),
        ),
      ).toEqual({ code: "FORBIDDEN", issues: ["mcp_app_off"] });
      expect((await rowOf(id))?.approvedAt).toBeNull();
    });

    it("refuses an app OneCLI does not know until the organization allows other apps", async () => {
      const clientId = unknownApp();
      publish(clientId);
      const id = await stored({ clientId });
      const approve = () =>
        mcp.approveMcpAuthorization(
          person(),
          id,
          { vaultId: VAULT, services: "all" },
          NOW,
        );
      expect(await refusalOf(approve())).toEqual({
        code: "FORBIDDEN",
        issues: ["mcp_app_off"],
      });
      await apps.setMcpAppAllowed(person(), "other", true, NOW);
      expect((await approve()).redirectTo).toContain("code=");
    });

    it("reads the switch of the organization that approves, not another's", async () => {
      await apps.setMcpAppAllowed(person(), "claude", false, NOW);
      const id = await stored();
      const decided = await mcp.approveMcpAuthorization(
        person(OTHER_USER, OTHER_ORG),
        id,
        { vaultId: OTHER_VAULT, services: "all" },
        NOW,
      );
      expect(decided.redirectTo).toContain("code=");
      expect(await rowOf(id)).toMatchObject({
        organizationId: OTHER_ORG,
        vaultId: OTHER_VAULT,
      });
    });

    it("refuses when the plan's limit on sessions is reached, and decides nothing", async () => {
      providers.initResourceHooks({
        ...providers.getResourceHooks(),
        beforeStartAgentSession: async () => {
          throw new errors.ServiceError("FORBIDDEN", "Limit reached.");
        },
      });
      const id = await stored();
      await expect(
        mcp.approveMcpAuthorization(
          person(),
          id,
          { vaultId: VAULT, services: "all" },
          NOW,
        ),
      ).rejects.toThrow("Limit reached.");
      expect((await rowOf(id))?.approvedAt).toBeNull();
    });

    it("refuses an end outside the window a session may have", async () => {
      const id = await stored();
      expect(
        (
          await refusalOf(
            mcp.approveMcpAuthorization(
              person(),
              id,
              { vaultId: VAULT, services: "all", end: { at: after(-HOUR) } },
              NOW,
            ),
          )
        ).code,
      ).toBe("UNPROCESSABLE");
      expect((await rowOf(id))?.approvedAt).toBeNull();
    });

    it("refuses a request whose time ran out", async () => {
      const id = await stored();
      await expect(
        mcp.approveMcpAuthorization(
          person(),
          id,
          { vaultId: VAULT, services: "all" },
          after(30 * MINUTE),
        ),
      ).rejects.toThrow(OVER);
      expect((await rowOf(id))?.approvedAt).toBeNull();
    });

    it("refuses a request whose return address the app does not list", async () => {
      const clientId = unknownApp();
      publish(clientId, {
        redirect_uris: ["https://elsewhere.mcpauthproof.example/callback"],
      });
      await apps.setMcpAppAllowed(person(), "other", true, NOW);
      const id = await stored({ clientId });
      expect(
        await refusalOf(
          mcp.approveMcpAuthorization(
            person(),
            id,
            { vaultId: VAULT, services: "all" },
            NOW,
          ),
        ),
      ).toEqual({
        code: "UNPROCESSABLE",
        issues: ["return_address_not_listed"],
      });
      expect((await rowOf(id))?.approvedAt).toBeNull();
    });

    it("approving twice is refused, and the first decision stands", async () => {
      const { id, code } = await approved({ services: [KEY_A] });
      const first = await rowOf(id);
      await expect(
        mcp.approveMcpAuthorization(
          person(MATE),
          id,
          { vaultId: VAULT_2, services: "all" },
          after(SECOND),
        ),
      ).rejects.toThrow(OVER);
      expect(await rowOf(id)).toEqual(first);
      expect((await trade(code)).token).toMatch(/^oc_agent_/);
    });

    it("of two approvals that cross, one decides", async () => {
      const id = await stored();
      const results = await Promise.allSettled(
        [USER, MATE].map((userId) =>
          mcp.approveMcpAuthorization(
            person(userId),
            id,
            { vaultId: VAULT, services: "all" },
            NOW,
          ),
        ),
      );
      expect(results.map((result) => result.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
    });
  });

  describe("denying", () => {
    it("deletes the request and tells the app the person said no", async () => {
      const id = await stored();
      const { redirectTo } = await mcp.denyMcpAuthorization(id, NOW);
      const url = new URL(redirectTo);
      expect(`${url.origin}${url.pathname}`).toBe(RETURN);
      expect([...url.searchParams.entries()].sort()).toEqual(
        [
          ["error", "access_denied"],
          ["iss", MCP],
          ["state", "app-state-1"],
        ].sort(),
      );
      expect(await rowOf(id)).toBeNull();
    });

    it("a denied request cannot be denied again, shown or approved", async () => {
      const id = await stored();
      await mcp.denyMcpAuthorization(id, NOW);
      await expect(mcp.denyMcpAuthorization(id, NOW)).rejects.toThrow(OVER);
      await expect(mcp.getMcpAuthorization(id, NOW)).rejects.toThrow(OVER);
      await expect(
        mcp.approveMcpAuthorization(
          person(),
          id,
          { vaultId: VAULT, services: "all" },
          NOW,
        ),
      ).rejects.toThrow(OVER);
    });

    it("cannot undo an approval: the request stays and its code still works", async () => {
      const { id, code } = await approved();
      await expect(mcp.denyMcpAuthorization(id, NOW)).rejects.toThrow(OVER);
      expect((await rowOf(id))?.approvedAt).toEqual(NOW);
      expect((await trade(code)).token).toMatch(/^oc_agent_/);
    });

    it("refuses a request whose time ran out", async () => {
      const id = await stored();
      await expect(
        mcp.denyMcpAuthorization(id, after(30 * MINUTE)),
      ).rejects.toThrow(OVER);
    });

    it("sends nobody to an address the app does not list, even to say no", async () => {
      const clientId = unknownApp();
      publish(clientId, {
        redirect_uris: ["https://elsewhere.mcpauthproof.example/callback"],
      });
      const id = await stored({ clientId });
      expect(await refusalOf(mcp.denyMcpAuthorization(id, NOW))).toEqual({
        code: "UNPROCESSABLE",
        issues: ["return_address_not_listed"],
      });
      expect(await rowOf(id)).not.toBeNull();
    });
  });

  describe("trading the code", () => {
    it("starts one agent session named after the app, and answers its token", async () => {
      const { id, code } = await approved();
      const made = await trade(code);
      expect(made.token).toMatch(/^oc_agent_/);
      const started = await sessionsOf();
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({
        name: "Claude",
        vaultId: VAULT,
        startedVia: "mcp",
        startedByUserId: USER,
        startedByMcpClient: CLAUDE,
        expiresAt: after(30 * DAY),
        endedAt: null,
      });
      expect(await rowOf(id)).toMatchObject({
        redeemedAt: after(30 * SECOND),
        agentSessionId: started[0]?.id,
      });
    });

    it("the token is the new session's own, and works", async () => {
      const { code } = await approved();
      const { token } = await trade(code);
      const [started] = await sessionsOf();
      expect(await auth.authenticateAgentSession(token, after(MINUTE))).toEqual(
        expect.objectContaining({
          sessionId: started?.id,
          organizationId: ORG,
          vaultId: VAULT,
        }),
      );
    });

    it("stores no token: only the id inside it and a hash", async () => {
      const { id, code } = await approved();
      const { token } = await trade(code);
      const [started] = await sessionsOf();
      expect(token).toContain(started?.tokenId);
      const kept = JSON.stringify([started, await rowOf(id)]);
      expect(kept).not.toContain(token);
      expect(kept).not.toContain(code);
    });

    it("says how long the token works, from the moment of the trade", async () => {
      const { code } = await approved({ end: { in: 60 * 60 } });
      expect((await trade(code)).expiresInSeconds).toBe(60 * 60 - 30);
    });

    it("says no length for a session with no end", async () => {
      const { code } = await approved({ end: { never: true } });
      expect((await trade(code)).expiresInSeconds).toBeNull();
      expect((await sessionsOf())[0]?.expiresAt).toBeNull();
    });

    it("gives the session the services the person chose, and no other", async () => {
      const { code } = await approved({ services: [KEY_B] });
      await trade(code);
      const [started] = await sessionsOf();
      const view = await sessions.getAgentSession(
        person(),
        started?.id ?? "",
        after(MINUTE),
      );
      expect(view.services.map((service) => service.id)).toEqual([KEY_B]);
    });

    it("all services are the vault's at the moment of the trade", async () => {
      const { code } = await approved({ services: "all" });
      await db.secret.delete({ where: { id: KEY_B } });
      await trade(code);
      const [started] = await sessionsOf();
      const view = await sessions.getAgentSession(
        person(),
        started?.id ?? "",
        after(MINUTE),
      );
      expect(view.services.map((service) => service.id)).toEqual([KEY_A]);
    });

    it("names the session of an app OneCLI does not know by its host", async () => {
      const clientId = unknownApp();
      publish(clientId, { client_name: "Totally Claude" });
      await apps.setMcpAppAllowed(person(), "other", true, NOW);
      const { code } = await approved({}, { clientId });
      await trade(code, { clientId });
      expect((await sessionsOf())[0]).toMatchObject({
        name: new URL(clientId).host,
        startedByMcpClient: clientId,
      });
    });

    it("writes one audit row with ids and names, by the person who approved", async () => {
      const { code } = await approved({ services: [KEY_A] });
      await trade(code);
      const [started] = await sessionsOf();
      expect(await auditRows()).toEqual([
        {
          action: "create",
          resource: "agent-session",
          source: "api",
          userId: USER,
          workspaceId: VAULT,
          metadata: {
            sessionId: started?.id,
            name: "Claude",
            vaultId: VAULT,
            tokenId: started?.tokenId,
            expiresAt: after(30 * DAY).toISOString(),
            services: "chosen",
            serviceCount: 1,
            via: "mcp",
            mcpClient: CLAUDE,
          },
        },
      ]);
    });

    it("no audit row holds the token, the code, the verifier or a hash", async () => {
      const { id, code } = await approved();
      const { token } = await trade(code);
      await tradeRefusalOf(trade(code));
      const [started] = await sessionsOf();
      const row = await rowOf(id);
      const text = JSON.stringify(
        await db.auditLog.findMany({ where: { organizationId: ORG } }),
      );
      expect(text).toContain(started?.id);
      for (const secret of [
        token,
        token.split("_").at(-1) ?? token,
        code,
        VERIFIER,
        started?.secretHash ?? "",
        row?.codeHash ?? "",
      ]) {
        expect(secret).not.toBe("");
        expect(text).not.toContain(secret);
      }
    });

    it("tells the gateway about the vault once the session exists", async () => {
      const { code } = await approved();
      flushed = [];
      await trade(code);
      expect(flushed).toContain(VAULT);
    });

    it("with the audit row refused, no session starts and the code is not spent", async () => {
      const { id, code } = await approved();
      await expect(
        whileRefusingAuditRows(
          db,
          "mcpauth_refuse_audit",
          `NEW.organization_id = '${ORG}'`,
          () => trade(code),
        ),
      ).rejects.toThrow();
      expect(await sessionsOf()).toEqual([]);
      expect((await rowOf(id))?.redeemedAt).toBeNull();
      expect((await trade(code)).token).toMatch(/^oc_agent_/);
    });
  });

  describe("a code used a second time", () => {
    it("is refused, and ends the session the first use started", async () => {
      const { code } = await approved();
      const { token } = await trade(code);
      expect(await tradeRefusalOf(trade(code))).toEqual(CODE_REFUSED);
      const started = await sessionsOf();
      expect(started).toHaveLength(1);
      expect(started[0]?.endedAt).toEqual(after(30 * SECOND));
      expect(
        await auth.authenticateAgentSession(token, after(MINUTE)),
      ).toBeNull();
    });

    it("writes the session's end with the reason mcp_code_reused, naming no person", async () => {
      const { code } = await approved();
      await trade(code);
      const [started] = await sessionsOf();
      await tradeRefusalOf(trade(code));
      const rows = await auditRows();
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({
        action: "delete",
        resource: "agent-session",
        userId: null,
        workspaceId: VAULT,
        metadata: {
          sessionId: started?.id,
          reason: "mcp_code_reused",
          by: "system",
        },
      });
    });

    it("tells the gateway about the vault whose session ended", async () => {
      const { code } = await approved();
      await trade(code);
      flushed = [];
      await tradeRefusalOf(trade(code));
      expect(flushed).toContain(VAULT);
    });

    it("ends the session whatever else the second use sent", async () => {
      const { code } = await approved();
      await trade(code);
      expect(
        await tradeRefusalOf(
          trade(code, {
            codeVerifier: WRONG_VERIFIER,
            clientId: unknownApp(),
          }),
        ),
      ).toEqual(CODE_REFUSED);
      expect((await sessionsOf())[0]?.endedAt).not.toBeNull();
    });

    it("a third use is refused too, and writes nothing more", async () => {
      const { code } = await approved();
      await trade(code);
      await tradeRefusalOf(trade(code));
      const rows = await auditRows();
      expect(await tradeRefusalOf(trade(code))).toEqual(CODE_REFUSED);
      expect(await auditRows()).toEqual(rows);
      expect(await sessionsOf()).toHaveLength(1);
    });

    it("of two uses that cross, one gets a token and that session is ended", async () => {
      const { code } = await approved();
      const results = await Promise.allSettled([trade(code), trade(code)]);
      expect(results.map((result) => result.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      const started = await sessionsOf();
      expect(started).toHaveLength(1);
      expect(started[0]?.endedAt).not.toBeNull();
    });

    it("leaves every other session of the person and the app", async () => {
      const first = await approved();
      const second = await approved();
      await trade(first.code);
      await trade(second.code);
      await tradeRefusalOf(trade(first.code));
      const started = await sessionsOf();
      expect(started.map((session) => session.endedAt !== null)).toEqual([
        true,
        false,
      ]);
    });

    it("ends no session of another organization that a row was made to name", async () => {
      const theirs = await approved(
        { vaultId: OTHER_VAULT },
        {},
        person(OTHER_USER, OTHER_ORG),
      );
      await trade(theirs.code);
      const [theirSession] = await sessionsOf(OTHER_ORG);
      const ours = await approved();
      await trade(ours.code);
      // A row of this organization, made to name their session.
      await db.mcpAuthorization.update({
        where: { id: ours.id },
        data: { agentSessionId: theirSession?.id },
      });
      await tradeRefusalOf(trade(ours.code));
      expect((await sessionsOf(OTHER_ORG))[0]?.endedAt).toBeNull();
    });
  });

  describe("a code that is refused", () => {
    /** Refused the one way, with nothing started and the code not spent. */
    const expectNothingStarted = async (id: string) => {
      expect(await sessionsOf()).toEqual([]);
      expect(await auditRows()).toEqual([]);
      expect(await rowOf(id)).toMatchObject({
        redeemedAt: null,
        agentSessionId: null,
      });
    };

    it("a code nobody was given", async () => {
      await approved();
      expect(await tradeRefusalOf(trade("no-such-code"))).toEqual(CODE_REFUSED);
      expect(await sessionsOf()).toEqual([]);
    });

    it("a code after its minute", async () => {
      const { id, code } = await approved();
      const at = (ms: number) =>
        mcp.redeemMcpAuthorizationCode(
          {
            code,
            codeVerifier: VERIFIER,
            clientId: CLAUDE,
            redirectUri: null,
            resource: null,
          },
          after(ms),
        );
      expect(await tradeRefusalOf(at(60 * SECOND))).toEqual(CODE_REFUSED);
      await expectNothingStarted(id);
      // One millisecond earlier it was still good.
      expect((await at(60 * SECOND - 1)).token).toMatch(/^oc_agent_/);
    });

    it("another app's client id", async () => {
      const { id, code } = await approved();
      expect(
        await tradeRefusalOf(
          trade(code, {
            clientId: "https://claude.ai/oauth/claude-code-client-metadata",
          }),
        ),
      ).toEqual(CODE_REFUSED);
      await expectNothingStarted(id);
    });

    it("a verifier that is not the secret behind the challenge", async () => {
      const { id, code } = await approved();
      expect(
        await tradeRefusalOf(trade(code, { codeVerifier: WRONG_VERIFIER })),
      ).toEqual(CODE_REFUSED);
      await expectNothingStarted(id);
    });

    it("the challenge sent as its own verifier", async () => {
      const { id, code } = await approved();
      expect(
        await tradeRefusalOf(trade(code, { codeVerifier: CHALLENGE })),
      ).toEqual(CODE_REFUSED);
      await expectNothingStarted(id);
    });

    it("a return address that differs from the one at sign-in", async () => {
      const { id, code } = await approved();
      expect(
        await tradeRefusalOf(trade(code, { redirectUri: `${RETURN}/` })),
      ).toEqual(CODE_REFUSED);
      await expectNothingStarted(id);
    });

    it("is not spent by a refusal: the app's own trade still works after", async () => {
      const { code } = await approved();
      await tradeRefusalOf(trade(code, { codeVerifier: WRONG_VERIFIER }));
      expect((await trade(code)).token).toMatch(/^oc_agent_/);
    });

    it("the app the organization turned off after the approval", async () => {
      const { id, code } = await approved();
      await apps.setMcpAppAllowed(person(), "claude", false, NOW);
      const refusal = await tradeRefusalOf(trade(code));
      expect(refusal.error).toBe("invalid_grant");
      expect(refusal.message).toContain("Claude");
      expect(await sessionsOf()).toEqual([]);
      expect((await rowOf(id))?.redeemedAt).toBeNull();
    });

    it("the person who approved lost the vault after the approval", async () => {
      const { id, code } = await approved();
      shut.add(`${USER} ${VAULT}`);
      expect(await tradeRefusalOf(trade(code))).toEqual(CODE_REFUSED);
      await expectNothingStarted(id);
    });

    it("the person who approved was suspended after the approval", async () => {
      const { id, code } = await approved();
      await db.organizationMember.update({
        where: { organizationId_userId: { organizationId: ORG, userId: USER } },
        data: { status: "suspended" },
      });
      expect(await tradeRefusalOf(trade(code))).toEqual(CODE_REFUSED);
      await expectNothingStarted(id);
    });

    it("the person who approved left the organization after the approval", async () => {
      const { id, code } = await approved();
      await db.organizationMember.delete({
        where: { organizationId_userId: { organizationId: ORG, userId: USER } },
      });
      expect(await tradeRefusalOf(trade(code))).toEqual(CODE_REFUSED);
      await expectNothingStarted(id);
    });

    it("a chosen service that left the vault after the approval", async () => {
      const { id, code } = await approved({ services: [KEY_A, KEY_B] });
      await db.secret.delete({ where: { id: KEY_B } });
      expect((await tradeRefusalOf(trade(code))).error).toBe("invalid_grant");
      await expectNothingStarted(id);
    });

    it("the vault deleted after the approval", async () => {
      const { code } = await approved();
      await db.workspace.delete({ where: { id: VAULT } });
      expect((await tradeRefusalOf(trade(code))).error).toBe("invalid_grant");
      expect(await sessionsOf()).toEqual([]);
    });

    it("the plan's limit on sessions reached after the approval, in the limit's own words", async () => {
      const { id, code } = await approved();
      providers.initResourceHooks({
        ...providers.getResourceHooks(),
        beforeStartAgentSession: async () => {
          throw new errors.ServiceError("FORBIDDEN", "Limit reached.");
        },
      });
      expect(await tradeRefusalOf(trade(code))).toEqual({
        error: "invalid_grant",
        message: "Limit reached.",
      });
      await expectNothingStarted(id);
    });

    it("a row made to name a vault of another organization starts nothing there", async () => {
      const { id, code } = await approved();
      await db.mcpAuthorization.update({
        where: { id },
        data: { vaultId: OTHER_VAULT },
      });
      expect((await tradeRefusalOf(trade(code))).error).toBe("invalid_grant");
      expect(await sessionsOf()).toEqual([]);
      expect(await sessionsOf(OTHER_ORG)).toEqual([]);
    });
  });

  describe("the address the app names when it trades", () => {
    it.each([
      ["none", null],
      ["the main address", { vaultId: null }],
    ])("a code for the main address takes %s", async (_what, resource) => {
      const { code } = await approved();
      expect((await trade(code, { resource })).token).toMatch(/^oc_agent_/);
    });

    it("a code for the main address is refused for a vault's, as invalid_target", async () => {
      const { id, code } = await approved();
      expect(
        await tradeRefusalOf(trade(code, { resource: { vaultId: VAULT } })),
      ).toEqual({
        error: "invalid_target",
        message: "The code was approved for another address.",
      });
      expect((await rowOf(id))?.redeemedAt).toBeNull();
      expect(await sessionsOf()).toEqual([]);
    });

    it.each([
      ["none", null],
      ["that vault's address", { vaultId: VAULT }],
    ])("a code for a vault's address takes %s", async (_what, resource) => {
      const { code } = await approved({}, { resourceVaultId: VAULT });
      expect((await trade(code, { resource })).token).toMatch(/^oc_agent_/);
    });

    it.each([
      ["the main address", { vaultId: null }],
      ["another vault's address", { vaultId: VAULT_2 }],
    ])(
      "a code for a vault's address is refused for %s",
      async (_what, resource) => {
        const { code } = await approved({}, { resourceVaultId: VAULT });
        expect((await tradeRefusalOf(trade(code, { resource }))).error).toBe(
          "invalid_target",
        );
        expect(await sessionsOf()).toEqual([]);
      },
    );

    it("says nothing of the address to a caller without the proof", async () => {
      const { code } = await approved();
      expect(
        await tradeRefusalOf(
          trade(code, {
            codeVerifier: WRONG_VERIFIER,
            resource: { vaultId: VAULT },
          }),
        ),
      ).toEqual(CODE_REFUSED);
    });
  });

  describe("the return address at the trade", () => {
    it("takes the same address as at sign-in", async () => {
      const { code } = await approved();
      expect((await trade(code, { redirectUri: RETURN })).token).toMatch(
        /^oc_agent_/,
      );
    });

    it("takes none: the proof ties the code to the app", async () => {
      const { code } = await approved();
      expect((await trade(code, { redirectUri: null })).token).toMatch(
        /^oc_agent_/,
      );
    });
  });

  describe("the clean-up", () => {
    it("deletes every row whose request ran out over an hour ago, and no other", async () => {
      const old = await stored({}, after(-2 * HOUR));
      const oldApproved = await stored({}, after(-2 * HOUR));
      await mcp.approveMcpAuthorization(
        person(),
        oldApproved,
        { vaultId: VAULT, services: "all" },
        after(-2 * HOUR),
      );
      // Ran out, but under an hour ago: a traded code can still be caught.
      const recent = await stored({}, after(-HOUR));
      const pending = await stored();
      expect(await mcp.runMcpAuthorizationCleanup(NOW)).toBe(2);
      expect(
        await Promise.all(
          [old, oldApproved, recent, pending].map(
            async (id) => (await rowOf(id)) !== null,
          ),
        ),
      ).toEqual([false, false, true, true]);
    });

    it("keeps a row at exactly an hour past its end", async () => {
      const id = await stored({}, after(-90 * MINUTE));
      expect(await mcp.runMcpAuthorizationCleanup(NOW)).toBe(0);
      expect(await rowOf(id)).not.toBeNull();
      expect(await mcp.runMcpAuthorizationCleanup(after(1))).toBe(1);
    });

    it("leaves the session a deleted row started", async () => {
      const { id, code } = await approved();
      await trade(code);
      await mcp.runMcpAuthorizationCleanup(after(2 * HOUR));
      expect(await rowOf(id)).toBeNull();
      expect((await sessionsOf())[0]?.endedAt).toBeNull();
    });

    it("deletes an address's count when its hour is over, not before", async () => {
      await stored();
      await mcp.runMcpAuthorizationCleanup(after(HOUR - 1));
      expect(await countersOf()).toBe(1);
      await mcp.runMcpAuthorizationCleanup(after(HOUR));
      expect(await countersOf()).toBe(0);
    });
  });
});
