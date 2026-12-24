import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";
import type { PersonSessionCaller } from "./agent-session-service.js";

/**
 * Who started an agent session, on REAL PostgreSQL: a session a chat app
 * started over MCP reads back with the app (`startedBy.mcpApp`), and a
 * session started any other way reads back with none.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

const P = "agsessmcp-";
const ORG = `${P}org`;
const VAULT = `${P}vault`;
const USER = `${P}user`;
const KEY_A = `${P}key-a`;
const NOW = new Date("2026-12-23T12:00:00Z");
const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const UNKNOWN = "https://app.agsessmcp.example:8443/client.json";

let db: Db;
let sessions: typeof import("./agent-session-service.js");
let access: typeof import("./agent-session-access.js");
let keys: typeof import("./managing-key-service.js");

const person: PersonSessionCaller = {
  userId: USER,
  userEmail: `${USER}@x.test`,
  organizationId: ORG,
};

/** A session a chat app started, as its sign-in makes one. */
const startedOverMcp = (mcpClient: string) =>
  db.$transaction(async (tx) =>
    sessions.startAgentSessionInTx(
      tx,
      {
        organizationId: ORG,
        vaultId: VAULT,
        name: "a chat app",
        expiresAt: null,
        starter: { via: "mcp", userId: USER, mcpClient },
        services: await access.resolveSessionServices(tx, ORG, VAULT, "all"),
      },
      NOW,
    ),
  );

const startedByOf = async (id: string) =>
  (await sessions.getAgentSession(person, id, NOW)).startedBy;

const reset = async () => {
  await db.auditLog.deleteMany({ where: { organizationId: ORG } });
  await db.agentSession.deleteMany({ where: { organizationId: ORG } });
  await db.managingKey.deleteMany({ where: { organizationId: ORG } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: VAULT } });
  await db.accessProfile.deleteMany({ where: { organizationId: ORG } });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.organization.deleteMany({ where: { id: ORG } });
  await db.user.deleteMany({ where: { id: USER } });
};

describe.skipIf(!PROOF_URL)(
  "the chat app that started a session (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.CREDENTIAL_PEPPER_SECRET =
        "pg-proof-credential-pepper-0123456789ab";
      ({ db } = await import("@onecli/db"));
      sessions = await import("./agent-session-service.js");
      access = await import("./agent-session-access.js");
      keys = await import("./managing-key-service.js");
      await reset();
    });

    afterAll(async () => {
      if (db) await reset();
      await db?.$disconnect();
    });

    beforeEach(async () => {
      await reset();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service.js");
      await db.user.create({
        data: {
          id: USER,
          email: `${USER}@x.test`,
          externalAuthId: USER,
          name: USER,
        },
      });
      await db.organization.create({
        data: { id: ORG, name: ORG, slug: ORG },
      });
      await db.organizationMember.create({
        data: {
          organizationId: ORG,
          userId: USER,
          userEmail: `${USER}@x.test`,
          role: "owner",
        },
      });
      await db.workspace.create({
        data: {
          id: VAULT,
          name: VAULT,
          slug: VAULT,
          organizationId: ORG,
          accessProfile: vaultAccessProfileCreate(ORG),
        },
      });
      await db.secret.create({
        data: {
          id: KEY_A,
          name: KEY_A,
          type: "generic",
          encryptedValue: "stored-value-9d2c",
          hostPattern: `${KEY_A}.example.com`,
          scope: "workspace",
          workspaceId: VAULT,
          organizationId: ORG,
        },
      });
    });

    it("a session Claude started reads back with Claude, and the person who connected it", async () => {
      const { id } = await startedOverMcp(CLAUDE);
      expect(await startedByOf(id)).toMatchObject({
        via: "mcp",
        person: USER,
        keyName: null,
        identity: null,
        mcpApp: { id: "claude", name: "Claude" },
      });
    });

    it("a session an app OneCLI does not know started reads back with its host", async () => {
      const { id } = await startedOverMcp(UNKNOWN);
      expect((await startedByOf(id)).mcpApp).toEqual({
        id: "other",
        name: "app.agsessmcp.example:8443",
      });
    });

    it("a session a person started by hand names no app", async () => {
      const { session } = await sessions.startAgentSession(
        person,
        { vaultId: VAULT, services: "all" },
        NOW,
      );
      expect(session.startedBy).toMatchObject({
        via: "dashboard",
        mcpApp: null,
      });
      expect((await startedByOf(session.id)).mcpApp).toBeNull();
    });

    it("a session a key started names no app", async () => {
      const { key } = await keys.createManagingKey({
        organizationId: ORG,
        userId: USER,
        name: "a key",
        permissions: ["manage"],
        expiresAt: null,
        createdVia: "api",
      });
      const { session } = await sessions.startAgentSession(
        { ...person, keyId: key.id, permissions: ["manage"] },
        { vaultId: VAULT, services: "all" },
        NOW,
      );
      expect(session.startedBy.via).not.toBe("mcp");
      expect(session.startedBy.mcpApp).toBeNull();
    });

    it("the list says the same of each session as its own read", async () => {
      const claude = await startedOverMcp(CLAUDE);
      const byHand = await sessions.startAgentSession(
        person,
        { vaultId: VAULT, services: "all" },
        NOW,
      );
      const listed = await sessions.listAgentSessions(
        person,
        { vaultId: VAULT },
        {
          where: {},
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 10,
        },
        NOW,
      );
      expect(
        Object.fromEntries(listed.map((row) => [row.id, row.startedBy.mcpApp])),
      ).toEqual({
        [claude.id]: { id: "claude", name: "Claude" },
        [byHand.session.id]: null,
      });
    });
  },
);
