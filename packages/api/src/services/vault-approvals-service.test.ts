import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  vaults: [] as { id: string; createdAt: Date }[],
  findManyArgs: null as { take?: number } | null,
  groupByIds: [] as string[],
  asked: [] as string[],
}));

vi.mock("@onecli/db", () => ({
  db: {
    workspace: {
      findMany: async (args: { take?: number }) => {
        state.findManyArgs = args;
        return state.vaults.slice(0, args.take);
      },
    },
    requestLog: {
      groupBy: async (args: { where: { workspaceId: { in: string[] } } }) => {
        state.groupByIds = args.where.workspaceId.in;
        return [];
      },
    },
  },
}));

vi.mock("./vault-service", () => ({
  assertVaultAccess: async () => {},
  usableVaultsWhere: async () => ({}),
}));

vi.mock("./gateway-approvals", () => ({
  decideApprovalAtGateway: async () => ({}),
  listPendingApprovalsAtGateway: async (actor: { workspaceId: string }) => {
    state.asked.push(actor.workspaceId);
    return [];
  },
  // The door is set up here: asking for it refuses nothing.
  requireGatewayDoor: () => ({ origin: "http://gw-internal", secret: "" }),
}));

vi.mock("./always-allow-service", () => ({ alwaysAllowApprovals: vi.fn() }));

const { listVaultApprovals, APPROVAL_VAULTS_MAX, APPROVAL_VAULTS_SCANNED } =
  await import("./vault-approvals-service");

const CALLER = {
  userId: "u1",
  organizationId: "org-1",
  userEmail: "u1@example.com",
} as Parameters<typeof listVaultApprovals>[0];

const vaults = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `v${String(i).padStart(5, "0")}`,
    createdAt: new Date(2026, 0, 1, 0, 0, n - i),
  }));

beforeEach(() => {
  state.findManyArgs = null;
  state.groupByIds = [];
  state.asked = [];
});

describe("listVaultApprovals with no vault named", () => {
  it("reads a bounded number of vaults", async () => {
    state.vaults = vaults(APPROVAL_VAULTS_SCANNED + 500);
    const { truncated } = await listVaultApprovals(CALLER, undefined);
    expect(state.findManyArgs?.take).toBe(APPROVAL_VAULTS_SCANNED + 1);
    expect(state.groupByIds).toHaveLength(APPROVAL_VAULTS_SCANNED);
    expect(state.asked).toHaveLength(APPROVAL_VAULTS_MAX);
    expect(truncated).toBe(true);
  });

  it("is not truncated when every vault is asked", async () => {
    state.vaults = vaults(3);
    const { truncated } = await listVaultApprovals(CALLER, undefined);
    expect(state.asked).toHaveLength(3);
    expect(truncated).toBe(false);
  });
});
