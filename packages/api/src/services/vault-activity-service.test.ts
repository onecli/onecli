import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  workspace: { findMany: vi.fn() },
  requestLog: { findMany: vi.fn() },
  agentSession: { findMany: vi.fn() },
  user: { findMany: vi.fn() },
}));
vi.mock("@onecli/db", async (original) => ({
  ...(await original<typeof import("@onecli/db")>()),
  db,
}));
vi.mock("./vault-service", () => ({
  assertVaultAccess: vi.fn(),
  usableVaultsWhere: async () => ({}),
}));

const { listActivity } = await import("./vault-activity-service");

const held = (id: string, approved_by: string, decision: string) => ({
  id,
  workspaceId: "v1",
  agentSessionId: "s1",
  decision: "approval",
  serviceIds: [],
  extraData: { decision, approved_by },
});

const read = () =>
  listActivity(
    { userId: "u1", organizationId: "org1", scope: "session" },
    {},
    { where: {}, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 51 },
  );

/** The people of a page. What each row says of them is the pg suites'. */
describe("who answered the held requests of a page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.workspace.findMany.mockResolvedValue([{ id: "v1" }]);
    db.agentSession.findMany.mockResolvedValue([]);
    db.user.findMany.mockResolvedValue([]);
  });

  it("is one read, of each person once, inside the caller's organization", async () => {
    db.requestLog.findMany.mockResolvedValue([
      held("r1", "u1", "approval_approved"),
      held("r2", "u2", "approval_approved"),
      held("r3", "u1", "approval_approved"),
    ]);
    await read();
    expect(db.user.findMany).toHaveBeenCalledTimes(1);
    expect(db.user.findMany.mock.calls[0]?.[0]).toMatchObject({
      where: {
        id: { in: ["u1", "u2"] },
        organizationMemberships: { some: { organizationId: "org1" } },
      },
    });
  });

  it("is no read at all when nobody answered", async () => {
    db.requestLog.findMany.mockResolvedValue([
      held("r1", "u1", "approval_cancelled"),
    ]);
    await read();
    expect(db.user.findMany).not.toHaveBeenCalled();
  });
});
