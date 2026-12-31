import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { doorFlushScopes } from "../testing/door-flush-scopes.js";
import { whileRefusingAuditRows } from "../testing/pg-refuse-audit-rows.js";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * Which chat apps may connect to an organization over MCP, on REAL
 * PostgreSQL: the switches as they start, and what turning one off ends.
 *
 * Another organization has a vault and a member of its own in every test,
 * and a session of the same app where a fence is proved.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

const P = "mcpapps-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}org-2`;
const ORGS = [ORG, OTHER_ORG];
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const OTHER_VAULT = `${P}other-vault`;
const VAULTS = [VAULT, VAULT_2, OTHER_VAULT];
const ADMIN = `${P}admin`;
const OTHER_USER = `${P}other-user`;
const USERS = [ADMIN, OTHER_USER];
const NOW = new Date("2026-12-23T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const GATEWAY = "http://gateway.mcpapps.test";

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CHATGPT = "https://chatgpt.com/oauth/client.json";
const CODEX = "https://chatgpt.com/oauth/codex/client.json";
const UNKNOWN = "https://app.mcpapps.example/client.json";

let db: Db;
let apps: typeof import("./mcp-app-service.js");
let sessions: typeof import("./agent-session-service.js");
let access: typeof import("./agent-session-access.js");
let errors: typeof import("./errors.js");

const admin = (organizationId = ORG, userId = ADMIN) => ({
  organizationId,
  userId,
  userEmail: `${userId}@x.test`,
});

/** A live session a chat app started, as its sign-in makes one. */
const mcpSession = (
  mcpClient: string,
  where: {
    organizationId?: string;
    vaultId?: string;
    userId?: string;
    expiresAt?: Date | null;
  } = {},
) => {
  const organizationId = where.organizationId ?? ORG;
  const vaultId = where.vaultId ?? VAULT;
  return db.$transaction(async (tx) =>
    sessions.startAgentSessionInTx(
      tx,
      {
        organizationId,
        vaultId,
        name: `by ${new URL(mcpClient).host}`,
        expiresAt:
          where.expiresAt === undefined
            ? new Date(NOW.getTime() + 24 * HOUR)
            : where.expiresAt,
        starter: {
          via: "mcp",
          userId: where.userId ?? ADMIN,
          mcpClient,
        },
        services: await access.resolveSessionServices(
          tx,
          organizationId,
          vaultId,
          "all",
        ),
      },
      NOW,
    ),
  );
};

/** When each of these sessions ended. null: it is live. */
const endedAtOf = async (...ids: string[]) => {
  const rows = await db.agentSession.findMany({
    where: { id: { in: ids } },
    select: { id: true, endedAt: true },
  });
  return ids.map((id) => rows.find((row) => row.id === id)?.endedAt ?? null);
};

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

/** The refusal of a call: its code and the reasons it carries. */
const refusalOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (err) {
    if (err instanceof errors.ServiceError) {
      return { code: err.code, issues: err.details.map((d) => d.issue) };
    }
    throw err;
  }
  throw new Error("the call was not refused");
};

/** What the gateway was told to flush since the test began. */
let flushed: string[] = [];

const reset = async () => {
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

describe.skipIf(!PROOF_URL)("chat apps over MCP (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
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
    apps = await import("./mcp-app-service.js");
    sessions = await import("./agent-session-service.js");
    access = await import("./agent-session-access.js");
    errors = await import("./errors.js");
    await reset();
  });

  afterAll(async () => {
    if (db) await reset();
    vi.unstubAllGlobals();
    await db?.$disconnect();
  });

  beforeEach(async () => {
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
      [ORG, ADMIN],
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
      await db.secret.create({
        data: {
          id: `${id}-key`,
          name: `${id}-key`,
          type: "generic",
          encryptedValue: "stored-value-9d2c",
          hostPattern: `${id}.example.com`,
          scope: "workspace",
          workspaceId: id,
          organizationId,
        },
      });
    }
    flushed = [];
  });

  describe("the switches", () => {
    it("a new organization has the seven known apps on and other off", async () => {
      expect(await apps.listMcpApps(ORG)).toEqual([
        { id: "chatgpt", name: "ChatGPT", allowed: true },
        { id: "claude", name: "Claude", allowed: true },
        { id: "claude-code", name: "Claude Code", allowed: true },
        { id: "codex", name: "Codex", allowed: true },
        { id: "cursor", name: "Grok Bot and Cursor", allowed: true },
        { id: "muse", name: "Muse", allowed: true },
        { id: "vscode", name: "VS Code", allowed: true },
        { id: "other", name: "Other apps", allowed: false },
      ]);
    });

    it("an organization that does not exist is not found", async () => {
      expect(await refusalOf(apps.listMcpApps(`${P}nobody`))).toEqual({
        code: "NOT_FOUND",
        issues: [],
      });
      expect(
        await refusalOf(
          apps.setMcpAppAllowed(admin(`${P}nobody`), "claude", false, NOW),
        ),
      ).toEqual({ code: "NOT_FOUND", issues: [] });
    });

    it("turning one off changes that one, in this organization only", async () => {
      const change = await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      expect(change).toEqual({
        id: "claude",
        name: "Claude",
        allowed: false,
        endedSessionCount: 0,
      });
      const off = async (organizationId: string) =>
        (await apps.listMcpApps(organizationId))
          .filter((app) => !app.allowed)
          .map((app) => app.id);
      expect(await off(ORG)).toEqual(["claude", "other"]);
      expect(await off(OTHER_ORG)).toEqual(["other"]);
    });

    it("turning other on lets the rest connect", async () => {
      const change = await apps.setMcpAppAllowed(admin(), "other", true, NOW);
      expect(change).toEqual({
        id: "other",
        name: "Other apps",
        allowed: true,
        endedSessionCount: 0,
      });
      expect((await apps.listMcpApps(ORG)).every((app) => app.allowed)).toBe(
        true,
      );
    });

    it("an app turned off and on again is on, and stored once", async () => {
      await apps.setMcpAppAllowed(admin(), "vscode", false, NOW);
      await apps.setMcpAppAllowed(admin(), "vscode", true, NOW);
      await apps.setMcpAppAllowed(admin(), "vscode", false, NOW);
      const row = await db.organization.findUniqueOrThrow({
        where: { id: ORG },
        select: { mcpAppsOff: true },
      });
      expect([...row.mcpAppsOff].sort()).toEqual(["other", "vscode"]);
    });
  });

  describe("turning an app off", () => {
    it("ends that app's live sessions and counts them", async () => {
      const first = await mcpSession(CLAUDE);
      const second = await mcpSession(CLAUDE, { vaultId: VAULT_2 });
      const change = await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      expect(change.endedSessionCount).toBe(2);
      expect(await endedAtOf(first.id, second.id)).toEqual([NOW, NOW]);
    });

    it("ends a session with no end too", async () => {
      const forever = await mcpSession(CLAUDE, { expiresAt: null });
      const change = await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      expect(change.endedSessionCount).toBe(1);
      expect(await endedAtOf(forever.id)).toEqual([NOW]);
    });

    it("leaves the sessions of every other app", async () => {
      const claude = await mcpSession(CLAUDE);
      const chatgpt = await mcpSession(CHATGPT);
      const unknown = await mcpSession(UNKNOWN);
      const change = await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      expect(change.endedSessionCount).toBe(1);
      expect(await endedAtOf(claude.id, chatgpt.id, unknown.id)).toEqual([
        NOW,
        null,
        null,
      ]);
    });

    it("tells ChatGPT from Codex, whose addresses share a host", async () => {
      const chatgpt = await mcpSession(CHATGPT);
      const codex = await mcpSession(CODEX);
      const change = await apps.setMcpAppAllowed(
        admin(),
        "chatgpt",
        false,
        NOW,
      );
      expect(change.endedSessionCount).toBe(1);
      expect(await endedAtOf(chatgpt.id, codex.id)).toEqual([NOW, null]);
    });

    it("other ends the sessions of every app OneCLI does not know, and no known app's", async () => {
      await apps.setMcpAppAllowed(admin(), "other", true, NOW);
      const unknown = await mcpSession(UNKNOWN);
      const another = await mcpSession("https://b.mcpapps.example/id.json");
      const claude = await mcpSession(CLAUDE);
      const change = await apps.setMcpAppAllowed(admin(), "other", false, NOW);
      expect(change.endedSessionCount).toBe(2);
      expect(await endedAtOf(unknown.id, another.id, claude.id)).toEqual([
        NOW,
        NOW,
        null,
      ]);
    });

    it("leaves a session the same person started another way", async () => {
      const claude = await mcpSession(CLAUDE);
      const { session: byHand } = await sessions.startAgentSession(
        admin(),
        { vaultId: VAULT, services: "all", name: "by hand" },
        NOW,
      );
      await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      expect(await endedAtOf(claude.id, byHand.id)).toEqual([NOW, null]);
    });

    it("leaves another organization's sessions of the same app", async () => {
      const ours = await mcpSession(CLAUDE);
      const theirs = await mcpSession(CLAUDE, {
        organizationId: OTHER_ORG,
        vaultId: OTHER_VAULT,
        userId: OTHER_USER,
      });
      const change = await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      expect(change.endedSessionCount).toBe(1);
      expect(await endedAtOf(ours.id, theirs.id)).toEqual([NOW, null]);
      expect(await auditRows(OTHER_ORG)).toEqual([]);
    });

    it("does not count a session that ended or ran out before", async () => {
      const ended = await mcpSession(CLAUDE);
      const before = new Date(NOW.getTime() - HOUR);
      await db.agentSession.update({
        where: { id: ended.id },
        data: { endedAt: before },
      });
      const ranOut = await mcpSession(CLAUDE);
      await db.agentSession.update({
        where: { id: ranOut.id },
        data: { expiresAt: before },
      });
      const change = await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      expect(change.endedSessionCount).toBe(0);
      expect(await endedAtOf(ended.id, ranOut.id)).toEqual([before, null]);
    });

    it("turning it on again brings no session back", async () => {
      const claude = await mcpSession(CLAUDE);
      await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      const change = await apps.setMcpAppAllowed(
        admin(),
        "claude",
        true,
        new Date(NOW.getTime() + HOUR),
      );
      expect(change).toMatchObject({ allowed: true, endedSessionCount: 0 });
      expect(await endedAtOf(claude.id)).toEqual([NOW]);
    });

    it("tells the gateway about the whole organization", async () => {
      await mcpSession(CLAUDE);
      flushed = [];
      await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      expect(flushed).toContain(`org:${ORG}`);
    });
  });

  describe("the audit rows", () => {
    it("a change writes one row of the organization, by the admin", async () => {
      await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      expect(await auditRows()).toEqual([
        {
          action: "update",
          resource: "organization",
          source: "api",
          userId: ADMIN,
          workspaceId: null,
          metadata: {
            organizationId: ORG,
            mcpApp: "claude",
            allowed: false,
            endedSessionCount: 0,
          },
        },
      ]);
    });

    it("each session ended has a row of its own that says why, beside the one row of the change", async () => {
      const first = await mcpSession(CLAUDE);
      const second = await mcpSession(CLAUDE, { vaultId: VAULT_2 });
      await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      const rows = await auditRows();
      expect(
        rows.filter((row) => row.resource === "organization"),
      ).toMatchObject([
        { action: "update", metadata: { endedSessionCount: 2 } },
      ]);
      const ended = rows.filter((row) => row.resource === "agent-session");
      expect(ended).toHaveLength(2);
      expect(ended).toEqual(
        expect.arrayContaining(
          [first, second].map((session) =>
            expect.objectContaining({
              action: "delete",
              workspaceId: session.vaultId,
              userId: null,
              metadata: expect.objectContaining({
                sessionId: session.id,
                reason: "mcp_app_turned_off",
              }),
            }),
          ),
        ),
      );
    });

    it("no row names a session's token", async () => {
      const session = await mcpSession(CLAUDE);
      await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      const text = JSON.stringify(await auditRows());
      expect(text).toContain(session.id);
      expect(text).not.toContain(session.token);
      expect(text).not.toContain(session.token.split("_").at(-1));
    });

    it("turning off an app that is off writes no row and ends nothing", async () => {
      await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      const rows = await auditRows();
      const again = await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      expect(again).toEqual({
        id: "claude",
        name: "Claude",
        allowed: false,
        endedSessionCount: 0,
      });
      expect(await auditRows()).toEqual(rows);
    });

    it("turning on an app that is on writes no row", async () => {
      const change = await apps.setMcpAppAllowed(admin(), "claude", true, NOW);
      expect(change).toMatchObject({ allowed: true, endedSessionCount: 0 });
      expect(await auditRows()).toEqual([]);
    });

    it("other is off from the start: turning it off writes no row", async () => {
      await apps.setMcpAppAllowed(admin(), "other", false, NOW);
      expect(await auditRows()).toEqual([]);
    });

    it("with the row refused, the app stays on and its sessions live", async () => {
      const session = await mcpSession(CLAUDE);
      await expect(
        whileRefusingAuditRows(
          db,
          "mcpapps_refuse_audit",
          `NEW.organization_id = '${ORG}'`,
          () => apps.setMcpAppAllowed(admin(), "claude", false, NOW),
        ),
      ).rejects.toThrow();
      expect(await endedAtOf(session.id)).toEqual([null]);
      expect(
        (await apps.listMcpApps(ORG)).find((app) => app.id === "claude")
          ?.allowed,
      ).toBe(true);
    });
  });

  describe("holdMcpAppAllowedInTx", () => {
    const hold = (
      appId: Parameters<typeof apps.holdMcpAppAllowedInTx>[2],
      organizationId = ORG,
    ) =>
      db.$transaction((tx) =>
        apps.holdMcpAppAllowedInTx(tx, organizationId, appId),
      );

    it("lets an app that is on through", async () => {
      await expect(hold("claude")).resolves.toBeUndefined();
    });

    it("refuses an app that is off, with the reason mcp_app_off", async () => {
      await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      expect(await refusalOf(hold("claude"))).toEqual({
        code: "FORBIDDEN",
        issues: [apps.MCP_APP_OFF_ISSUE],
      });
      expect(apps.MCP_APP_OFF_ISSUE).toBe("mcp_app_off");
    });

    it("names the app in the sentence a person reads", async () => {
      await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      await expect(hold("claude")).rejects.toThrow(/Claude/);
    });

    it("refuses other from the start", async () => {
      expect(await refusalOf(hold("other"))).toEqual({
        code: "FORBIDDEN",
        issues: ["mcp_app_off"],
      });
    });

    it("reads this organization's switch, not another's", async () => {
      await apps.setMcpAppAllowed(admin(), "claude", false, NOW);
      await expect(hold("claude", OTHER_ORG)).resolves.toBeUndefined();
    });

    it("an organization that does not exist is not found", async () => {
      expect(await refusalOf(hold("claude", `${P}nobody`))).toEqual({
        code: "NOT_FOUND",
        issues: [],
      });
    });
  });
});
