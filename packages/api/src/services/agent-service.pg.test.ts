import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * `getAgentDetail` on REAL PostgreSQL — the Install page's verify signal.
 * Laws: `recentRequestAt` reflects only requests inside the lookback window
 * (an older request reads as null, so the query stays bounded on the
 * (vault_id, created_at) index), and the read is workspace-fenced — another
 * workspace's agent id is NOT_FOUND, never a cross-workspace disclosure (the
 * planted negative control).
 *
 * Env-gated like the other proof suites; see pg-proof.ts.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Agents = typeof import("./agent-service");

let db: Db;
let agents: Agents;

const P = "agd-";
const ORG = `${P}org`;
const WORKSPACE = `${P}proj`;
const OTHER_WORKSPACE = `${P}other-proj`;
const AGENT_ACTIVE = `${P}agent-active`;
const AGENT_IDLE = `${P}agent-idle`;
const AGENT_FRESH = `${P}agent-fresh`;
const AGENT_FOREIGN = `${P}agent-foreign`;

const reset = async () => {
  await db.requestLog.deleteMany({ where: { workspaceId: { startsWith: P } } });
  // By id AND identifier: service-created rows carry uuid ids but P-prefixed
  // identifiers, and a mid-test failure must not leak them past reset.
  await db.agent.deleteMany({
    where: {
      OR: [{ id: { startsWith: P } }, { identifier: { startsWith: P } }],
    },
  });
  await db.workspace.deleteMany({ where: { id: { startsWith: P } } });
  await db.organization.deleteMany({ where: { id: { startsWith: P } } });
};

const requestLogRow = (agentId: string, createdAt: Date) => ({
  workspaceId: WORKSPACE,
  agentId,
  method: "GET",
  host: "api.example.com",
  path: "/v1/ping",
  provider: "custom",
  status: 200,
  latencyMs: 12,
  injectionCount: 1,
  createdAt,
});

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  ({ db } = await import("@onecli/db"));
  agents = await import("./agent-service");
  await reset();

  await db.organization.create({ data: { id: ORG, name: ORG, slug: ORG } });
  await db.workspace.create({
    data: { id: WORKSPACE, name: WORKSPACE, organizationId: ORG },
  });
  await db.workspace.create({
    data: { id: OTHER_WORKSPACE, name: OTHER_WORKSPACE, organizationId: ORG },
  });

  const agent = (id: string, workspaceId: string) =>
    db.agent.create({
      data: {
        id,
        workspaceId,
        name: id,
        identifier: id,
      },
    });
  await agent(AGENT_ACTIVE, WORKSPACE);
  await agent(AGENT_IDLE, WORKSPACE);
  await agent(AGENT_FRESH, WORKSPACE);
  await agent(AGENT_FOREIGN, OTHER_WORKSPACE);
});

afterAll(async () => {
  if (!PROOF_URL) return;
  await reset();
});

describe.skipIf(!PROOF_URL)("getAgentDetail over real PostgreSQL", () => {
  it("returns the newest in-window request as recentRequestAt", async () => {
    const older = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const newest = new Date(Date.now() - 60 * 1000);
    await db.requestLog.create({ data: requestLogRow(AGENT_ACTIVE, older) });
    await db.requestLog.create({ data: requestLogRow(AGENT_ACTIVE, newest) });

    const detail = await agents.getAgentDetail(WORKSPACE, AGENT_ACTIVE);
    expect(detail.identifier).toBe(AGENT_ACTIVE);
    expect(detail.recentRequestAt?.getTime()).toBe(newest.getTime());
  });

  it("reads a request older than the window as null (bounded lookback)", async () => {
    const beyondWindow = new Date(
      Date.now() - agents.RECENT_REQUEST_WINDOW_MS - 60 * 60 * 1000,
    );
    await db.requestLog.create({
      data: requestLogRow(AGENT_IDLE, beyondWindow),
    });

    const detail = await agents.getAgentDetail(WORKSPACE, AGENT_IDLE);
    expect(detail.recentRequestAt).toBeNull();
  });

  it("reads an agent with no requests at all as null", async () => {
    const detail = await agents.getAgentDetail(WORKSPACE, AGENT_FRESH);
    expect(detail.recentRequestAt).toBeNull();
  });

  it("does not attribute another agent's requests", async () => {
    // AGENT_ACTIVE has rows from the first test; AGENT_FRESH must stay null.
    const detail = await agents.getAgentDetail(WORKSPACE, AGENT_FRESH);
    expect(detail.recentRequestAt).toBeNull();
  });

  it("NOT_FOUNDs another workspace's agent id (cross-workspace control)", async () => {
    await expect(
      agents.getAgentDetail(WORKSPACE, AGENT_FOREIGN),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("NOT_FOUNDs an unknown agent id", async () => {
    await expect(
      agents.getAgentDetail(WORKSPACE, `${P}nope`),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe.skipIf(!PROOF_URL)("deleting an agent (real PostgreSQL)", () => {
  it("deletes the workspace's last agent", async () => {
    // Every agent is deletable, and a workspace with no agents is valid.
    const LONE_WS = `${P}proj-lone`;
    const LONE_AGENT = `${P}agent-lone`;
    await db.workspace.create({
      data: { id: LONE_WS, name: LONE_WS, organizationId: ORG },
    });
    await db.agent.create({
      data: {
        id: LONE_AGENT,
        workspaceId: LONE_WS,
        name: LONE_AGENT,
        identifier: LONE_AGENT,
      },
    });

    await expect(
      agents.deleteAgent(LONE_WS, LONE_AGENT),
    ).resolves.not.toThrow();
    expect(await db.agent.findUnique({ where: { id: LONE_AGENT } })).toBeNull();
    expect(await db.agent.count({ where: { workspaceId: LONE_WS } })).toBe(0);
  });
});
