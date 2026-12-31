import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";
import type { OrgRole } from "../../providers/types.js";
import { errorBodySchema } from "./errors.js";
import type { OrgMcpApp, OrgMcpAppChange } from "./org-mcp-apps.js";

/**
 * `/v2/org/mcp-apps` on REAL PostgreSQL through the real HTTP stack:
 *
 *   - every member reads the switches of their own organization;
 *   - only an admin or the owner changes one, and a member, another
 *     organization and a caller with no sign-in change nothing;
 *   - turning an app off ends its sessions, says how many, and is audited;
 *   - a body or an app id that is not valid is refused in the one error shape.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

/** What the auth middleware answers for an org the caller is not in. */
const FOREIGN_ORG_STATUS = 401;

type Db = typeof import("@onecli/db").db;
type App = Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

let db: Db;
let app: App;
let sessions: typeof import("../../services/agent-session-service.js");
let access: typeof import("../../services/agent-session-access.js");

const P = "v2orgmcpapps-";
const ORG_A = `${P}org-a`;
const ORG_B = `${P}org-b`;
const ORGS = [ORG_A, ORG_B];
const OWNER = `${P}owner`;
const ADMIN = `${P}admin`;
const MEMBER = `${P}member`;
const OTHER = `${P}other-owner`;
const USERS = [OWNER, ADMIN, MEMBER, OTHER];
const VAULT_A = `${ORG_A}-vault`;
const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const session = (user: string) => `Bearer session-${user}`;

const list = (user: string, org: string) =>
  app.request("/v2/org/mcp-apps", {
    headers: { authorization: session(user), "x-organization-id": org },
  });

const patch = (user: string, org: string, appId: string, body: unknown) =>
  app.request(`/v2/org/mcp-apps/${appId}`, {
    method: "PATCH",
    headers: {
      authorization: session(user),
      "x-organization-id": org,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

/** The apps an organization has turned off, as stored. */
const offIn = async (org: string) =>
  [
    ...(
      await db.organization.findUniqueOrThrow({
        where: { id: org },
        select: { mcpAppsOff: true },
      })
    ).mcpAppsOff,
  ].sort();

const auditOf = (org: string) =>
  db.auditLog.findMany({
    where: { organizationId: org, resource: "organization" },
    select: { action: true, userId: true, source: true, metadata: true },
    orderBy: { createdAt: "asc" },
  });

/** A live session Claude started on the first organization's vault. */
const claudeSession = () =>
  db.$transaction(async (tx) =>
    sessions.startAgentSessionInTx(
      tx,
      {
        organizationId: ORG_A,
        vaultId: VAULT_A,
        name: "Claude",
        expiresAt: null,
        starter: { via: "mcp", userId: MEMBER, mcpClient: CLAUDE },
        services: await access.resolveSessionServices(
          tx,
          ORG_A,
          VAULT_A,
          "all",
        ),
      },
      new Date(),
    ),
  );

const reset = async () => {
  await db.auditLog.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.agentSession.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.user.deleteMany({ where: { id: { in: USERS } } });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
};

describe.skipIf(!PROOF_URL)("/v2/org/mcp-apps (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    ({ db } = await import("@onecli/db"));
    sessions = await import("../../services/agent-session-service.js");
    access = await import("../../services/agent-session-access.js");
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
          return user ? { id: `${user}-auth`, email: `${user}@ex.com` } : null;
        },
      },
      {
        hooks: {
          accessCheck: {
            roleOf,
            canUseVault: async (userId, vault) =>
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
    const { vaultAccessProfileCreate } =
      await import("../../services/access-profile-service.js");
    for (const org of ORGS) {
      await db.organization.create({
        data: { id: org, name: `${org}-name`, slug: `${org}-slug` },
      });
      await db.workspace.create({
        data: {
          id: `${org}-vault`,
          name: "vault",
          organizationId: org,
          accessProfile: vaultAccessProfileCreate(org),
        },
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
    if (db) await reset();
    await db?.$disconnect();
  });

  it("a member reads every app and its switch, in one page", async () => {
    const res = await list(MEMBER, ORG_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: OrgMcpApp[];
      nextCursor: string | null;
    };
    expect(body).toEqual({
      data: [
        { id: "chatgpt", name: "ChatGPT", allowed: true },
        { id: "claude", name: "Claude", allowed: true },
        { id: "claude-code", name: "Claude Code", allowed: true },
        { id: "codex", name: "Codex", allowed: true },
        { id: "cursor", name: "Grok Bot and Cursor", allowed: true },
        { id: "muse", name: "Muse", allowed: true },
        { id: "vscode", name: "VS Code", allowed: true },
        { id: "other", name: "Other apps", allowed: false },
      ],
      nextCursor: null,
    });
  });

  it.each([ADMIN, OWNER])("%s turns an app off", async (user) => {
    const res = await patch(user, ORG_A, "claude", { allowed: false });
    expect(res.status).toBe(200);
    expect((await res.json()) as OrgMcpAppChange).toEqual({
      id: "claude",
      name: "Claude",
      allowed: false,
      endedSessionCount: 0,
    });
    expect(await offIn(ORG_A)).toEqual(["claude", "other"]);
  });

  it("an admin lets other apps connect, and the list says so", async () => {
    const res = await patch(ADMIN, ORG_A, "other", { allowed: true });
    expect(res.status).toBe(200);
    const body = (await (await list(MEMBER, ORG_A)).json()) as {
      data: OrgMcpApp[];
    };
    expect(body.data.find((row) => row.id === "other")?.allowed).toBe(true);
  });

  it("a member cannot change a switch, and nothing changes", async () => {
    const res = await patch(MEMBER, ORG_A, "claude", { allowed: false });
    expect(res.status).toBe(403);
    expect(await offIn(ORG_A)).toEqual(["other"]);
    expect(await auditOf(ORG_A)).toEqual([]);
  });

  it("a change is audited with the admin, the app and the count, in the API's name", async () => {
    await patch(ADMIN, ORG_A, "vscode", { allowed: false });
    expect(await auditOf(ORG_A)).toEqual([
      {
        action: "update",
        userId: ADMIN,
        source: "api",
        metadata: {
          organizationId: ORG_A,
          mcpApp: "vscode",
          allowed: false,
          endedSessionCount: 0,
        },
      },
    ]);
  });

  it("a switch already as asked answers 200 and writes no audit row", async () => {
    const res = await patch(ADMIN, ORG_A, "claude", { allowed: true });
    expect(res.status).toBe(200);
    expect((await res.json()) as OrgMcpAppChange).toMatchObject({
      allowed: true,
      endedSessionCount: 0,
    });
    expect(await auditOf(ORG_A)).toEqual([]);
  });

  it("turning an app off ends its sessions and says how many", async () => {
    const started = await claudeSession();
    const res = await patch(ADMIN, ORG_A, "claude", { allowed: false });
    expect(((await res.json()) as OrgMcpAppChange).endedSessionCount).toBe(1);
    const row = await db.agentSession.findUniqueOrThrow({
      where: { id: started.id },
      select: { endedAt: true },
    });
    expect(row.endedAt).not.toBeNull();
  });

  it("reads and changes the caller's own organization only", async () => {
    await patch(ADMIN, ORG_A, "claude", { allowed: false });
    const theirs = (await (await list(OTHER, ORG_B)).json()) as {
      data: OrgMcpApp[];
    };
    expect(theirs.data.find((row) => row.id === "claude")?.allowed).toBe(true);
    expect(await offIn(ORG_B)).toEqual(["other"]);
  });

  it("another organization's owner cannot read or change this one's", async () => {
    expect((await list(OTHER, ORG_A)).status).toBe(FOREIGN_ORG_STATUS);
    expect(
      (await patch(OTHER, ORG_A, "claude", { allowed: false })).status,
    ).toBe(FOREIGN_ORG_STATUS);
    expect(await offIn(ORG_A)).toEqual(["other"]);
  });

  it("a caller with no sign-in is refused", async () => {
    const read = await app.request("/v2/org/mcp-apps");
    expect(read.status).toBe(401);
    const write = await app.request("/v2/org/mcp-apps/claude", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allowed: false }),
    });
    expect(write.status).toBe(401);
    expect(await offIn(ORG_A)).toEqual(["other"]);
  });

  it.each([
    ["an app OneCLI has no switch for", "windsurf", { allowed: false }],
    ["an id in another case", "Claude", { allowed: false }],
    ["allowed that is not true or false", "claude", { allowed: "no" }],
    ["no allowed", "claude", {}],
    ["a field the route does not take", "claude", { allowed: false, x: 1 }],
  ])(
    "refuses %s in the one error shape, and changes nothing",
    async (_what, appId, body) => {
      const res = await patch(ADMIN, ORG_A, appId, body);
      expect(res.status).toBe(422);
      const parsed = errorBodySchema.parse(await res.json());
      expect(parsed.error.code).toBe("validation_failed");
      expect(parsed.error.details.length).toBeGreaterThan(0);
      expect(await offIn(ORG_A)).toEqual(["other"]);
    },
  );
});
