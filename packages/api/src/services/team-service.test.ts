import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamHooks } from "../providers/hooks/team-hooks";

// The free member lifecycle: removing a member and what it takes with them.
// Signing the leaver out is the edition's business, reached through the team
// hooks; the hook slot is mocked so the suite runs identically in both lanes.

const state = vi.hoisted(() => ({
  membership: null as Record<string, unknown> | null,
  memberDeletes: [] as Record<string, unknown>[],
  workspaceAccessDeletes: [] as Record<string, unknown>[],
  groupMemberDeletes: [] as Record<string, unknown>[],
  membershipCount: 1,
  workspaceFindManyArgs: [] as Record<string, unknown>[],
  personalWorkspaces: [] as { id: string }[],
  hashedKeyUpdates: [] as Record<string, unknown>[],
  hashedKeysTurnedOff: 0,
  auditRows: [] as Record<string, unknown>[],
}));

const hooks = vi.hoisted(() => ({
  afterMemberRemoved: vi.fn(async () => "disabled" as const),
}));

vi.mock("../providers/hooks/team-hooks", () => ({
  getTeamHooks: () =>
    ({
      beforeAddingSeat: async () => {},
      afterMemberJoined: async () => {},
      membersWithManagedRoles: async () => [],
      vaultMembers: async () => new Map(),
      afterMemberRemoved: hooks.afterMemberRemoved,
    }) satisfies TeamHooks,
}));

// removeMember deletes truly-personal workspaces via workspace-service.deleteWorkspace
// — stub it so the real cascade (a callback $transaction) doesn't run, and so we
// can assert exactly which workspaces were deleted.
const workspaceService = vi.hoisted(() => ({
  deleteWorkspace: vi.fn(async () => {}),
}));

vi.mock("./workspace-service", () => workspaceService);

vi.mock("../lib/gateway-invalidate", () => ({
  flushGatewayCache: vi.fn(),
}));

vi.mock("@onecli/db", () => ({
  db: {
    organizationMember: {
      findUnique: async () => state.membership,
      delete: async (args: Record<string, unknown>) => {
        state.memberDeletes.push(args);
        return args;
      },
      count: async () => state.membershipCount,
    },
    workspace: {
      findMany: async (args: Record<string, unknown>) => {
        state.workspaceFindManyArgs.push(args);
        return state.personalWorkspaces;
      },
    },
    managingKey: {
      updateMany: async (args: Record<string, unknown>) => {
        state.hashedKeyUpdates.push(args);
        return { count: state.hashedKeysTurnedOff };
      },
    },
    workspaceAccess: {
      deleteMany: async (args: Record<string, unknown>) => {
        state.workspaceAccessDeletes.push(args);
        return { count: 0 };
      },
    },
    groupMember: {
      deleteMany: async (args: Record<string, unknown>) => {
        state.groupMemberDeletes.push(args);
        return { count: 0 };
      },
    },
    auditLog: {
      create: async (args: Record<string, unknown>) => {
        state.auditRows.push(args);
        return args;
      },
    },
  },
}));

import { removeMember } from "./team-service";

beforeEach(() => {
  state.membership = null;
  state.memberDeletes = [];
  state.workspaceAccessDeletes = [];
  state.groupMemberDeletes = [];
  state.membershipCount = 1;
  state.workspaceFindManyArgs = [];
  state.personalWorkspaces = [];
  state.hashedKeyUpdates = [];
  state.hashedKeysTurnedOff = 0;
  state.auditRows = [];
  hooks.afterMemberRemoved.mockClear();
  workspaceService.deleteWorkspace.mockClear();
});

const TARGET_MEMBERSHIP = {
  role: "member",
  status: "active",
  userEmail: "t@a.com",
  user: { externalAuthId: "sub-t" },
};

describe("removeMember", () => {
  it("turns off every managing key the leaver has in the organization, and keeps the rows", async () => {
    state.membership = TARGET_MEMBERSHIP;
    state.hashedKeysTurnedOff = 2;

    await removeMember("org-1", "user-t");

    // Updates, never deletes. First the old-key pass (its audit count reads
    // it), then the departure step turns off every key the leaver holds in
    // this organization, of every kind.
    expect(state.hashedKeyUpdates).toEqual([
      {
        where: {
          organizationId: "org-1",
          userId: "user-t",
          createdVia: "migrated",
          revokedAt: null,
        },
        data: { revokedAt: expect.any(Date) },
      },
      {
        where: { organizationId: "org-1", userId: "user-t", revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      },
    ]);
  });
  it("computes the ownership inputs pre-delete and signs out after the delete", async () => {
    state.membership = TARGET_MEMBERSHIP;
    state.membershipCount = 1;

    await expect(removeMember("org-1", "user-t")).resolves.toBe("disabled");
    expect(state.memberDeletes).toHaveLength(1);
    expect(hooks.afterMemberRemoved).toHaveBeenCalledWith({
      userId: "user-t",
      externalAuthId: "sub-t",
      organizationId: "org-1",
      membershipCount: 1,
    });
  });

  it("voluntary self-leave never signs the leaver out", async () => {
    state.membership = TARGET_MEMBERSHIP;
    await expect(
      removeMember("org-1", "user-t", { revokeIdentity: false }),
    ).resolves.toBe("skipped");
    expect(state.memberDeletes).toHaveLength(1);
    expect(hooks.afterMemberRemoved).not.toHaveBeenCalled();
  });

  it("refuses to remove the owner or a non-member, before deleting anything", async () => {
    state.membership = { ...TARGET_MEMBERSHIP, role: "owner" };
    await expect(removeMember("org-1", "user-t")).rejects.toThrow(
      "The organization owner cannot be removed",
    );
    state.membership = null;
    await expect(removeMember("org-1", "user-t")).rejects.toThrow(
      "User is not a member of this organization",
    );
    expect(state.memberDeletes).toEqual([]);
    expect(hooks.afterMemberRemoved).not.toHaveBeenCalled();
  });

  it("revokes the member's shared-in bindings + group memberships in the org", async () => {
    // Without this, re-inviting the user later would resurrect every old share.
    // Scoped to this org so their shares elsewhere are untouched.
    state.membership = TARGET_MEMBERSHIP;
    await removeMember("org-1", "user-t");
    expect(state.workspaceAccessDeletes[0]).toMatchObject({
      where: { userId: "user-t", workspace: { organizationId: "org-1" } },
    });
    expect(state.groupMemberDeletes[0]).toMatchObject({
      where: { userId: "user-t", group: { organizationId: "org-1" } },
    });
  });

  it("deletes only truly-personal workspaces (13b), stripping the leaver's other bindings", async () => {
    // Since usage is bindings-only, the delete set is: the leaver's personal
    // vault, always, and the ones created by the leaver that they STILL hold
    // their own binding on (`some: { userId }`) and no one else holds one on
    // (`none` of another user's direct binding OR any group binding — group
    // rows have a null userId, caught by the groupId arm). The `some` arm is
    // what spares a workspace the leaver was removed from and an admin
    // adopted (zero bindings) from being destroyed. `personal-1` is such a
    // workspace.
    state.membership = TARGET_MEMBERSHIP;
    state.personalWorkspaces = [{ id: "personal-1" }];

    await removeMember("org-1", "user-t");

    expect(state.workspaceFindManyArgs[0]).toMatchObject({
      where: {
        organizationId: "org-1",
        OR: [
          { personalUserId: "user-t" },
          {
            createdByUserId: "user-t",
            accessBindings: {
              some: { userId: "user-t" },
              none: {
                OR: [{ userId: { not: "user-t" } }, { groupId: { not: null } }],
              },
            },
          },
        ],
      },
    });
    expect(workspaceService.deleteWorkspace).toHaveBeenCalledTimes(1);
    expect(workspaceService.deleteWorkspace).toHaveBeenCalledWith("personal-1");
    // The leaver's own binding on the surviving (shared) workspaces is still
    // stripped by the org-scoped deleteMany.
    expect(state.workspaceAccessDeletes[0]).toMatchObject({
      where: { userId: "user-t", workspace: { organizationId: "org-1" } },
    });
  });

  it("deletes nothing when the leaver's workspaces are all shared or admin-adopted", async () => {
    // The filter returns no truly-personal workspaces, so shared workspaces — and a
    // binding-less workspace an admin adopted (`some: { userId }` fails) — survive;
    // only the leaver's own binding on them is stripped, above.
    state.membership = TARGET_MEMBERSHIP;
    state.personalWorkspaces = [];

    await removeMember("org-1", "user-t");

    expect(workspaceService.deleteWorkspace).not.toHaveBeenCalled();
  });
});
