import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamHooks } from "../providers/hooks/team-hooks";

// The free member lifecycle: removing a member and what it takes with them.
// Signing the leaver out is the edition's business, reached through the team
// hooks; the hook slot is mocked so the suite runs identically in both lanes.

const state = vi.hoisted(() => ({
  membership: null as Record<string, unknown> | null,
  memberDeletes: [] as Record<string, unknown>[],
  liveSessionVaults: [] as string[],
  sessionEnds: [] as Record<string, unknown>[],
  workspaceAccessDeletes: [] as Record<string, unknown>[],
  groupMemberDeletes: [] as Record<string, unknown>[],
  membershipCount: 1,
  workspaceFindManyArgs: [] as Record<string, unknown>[],
  soleWorkspaces: [] as { id: string }[],
  hashedKeyUpdates: [] as Record<string, unknown>[],
  hashedKeysTurnedOff: 0,
  /** The leaver's live computers in the organization. */
  computers: [] as { id: string; name: string }[],
  computerRemovals: [] as Record<string, unknown>[],
  authKeyRevokes: [] as Record<string, unknown>[],
  /** The metadata of each audit row written, as it was bound. */
  auditMetadata: [] as unknown[],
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

// removeMember deletes the leaver's sole workspaces via workspace-service.deleteWorkspace
// — stub it so the real cascade (a callback $transaction) doesn't run, and so we
// can assert exactly which workspaces were deleted.
const workspaceService = vi.hoisted(() => ({
  deleteWorkspace: vi.fn(async () => {}),
}));

vi.mock("./workspace-service", () => workspaceService);

const gateway = vi.hoisted(() => ({ flushGatewayCache: vi.fn() }));
vi.mock("../lib/gateway-invalidate", () => gateway);

vi.mock("@onecli/db", () => {
  const db = {
    // The removal's one transaction runs on the same stand-in.
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    // The audit write is one statement for all the rows, whose metadata is
    // bound as one list. Every row is written: the rows themselves are the
    // pg test's to prove. The removal's lock is the other statement here.
    $executeRaw: async (_sql: TemplateStringsArray, ...values: unknown[]) => {
      const bound = values
        .flat()
        .filter(
          (value): value is string =>
            typeof value === "string" && value.startsWith("{"),
        );
      state.auditMetadata.push(...bound.map((value) => JSON.parse(value)));
      return bound.length;
    },
    identity: {
      updateManyAndReturn: async ({ where, data }: Record<string, unknown>) => {
        state.computerRemovals.push({ where, data });
        return state.computers.map((computer) => ({
          ...computer,
          organizationId: "org-1",
          vaultId: null,
          userId: "user-t",
        }));
      },
    },
    identityAuthKey: {
      updateMany: async (args: Record<string, unknown>) => {
        state.authKeyRevokes.push(args);
        return { count: state.computers.length };
      },
    },
    agentSession: {
      // The one statement that ends them answers the sessions it ended.
      updateManyAndReturn: async ({ where, data }: Record<string, unknown>) => {
        state.sessionEnds.push({ where, data });
        return state.liveSessionVaults.map((vaultId, at) => ({
          id: `session-${at}`,
          name: `session-${at}`,
          organizationId: "org-1",
          vaultId,
          startedByKeyId: null,
        }));
      },
    },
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
        return state.soleWorkspaces;
      },
    },
    // Keys go off through the one write for it: it reads which keys the
    // caller's `where` selects, then turns those off by id.
    managingKey: {
      findMany: async (args: Record<string, unknown>) => {
        state.hashedKeyUpdates.push({ where: args.where });
        return Array.from({ length: state.hashedKeysTurnedOff }, (_, n) => ({
          id: `key-${n}`,
          organizationId: "org-1",
        }));
      },
      // Recorded beside the `where` that chose the keys.
      updateMany: async (args: Record<string, unknown>) => {
        const chosen = state.hashedKeyUpdates.at(-1);
        if (chosen) chosen.data = args.data;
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
  };
  return { db };
});

import { removeMember } from "./team-service";

beforeEach(() => {
  state.liveSessionVaults = [];
  state.sessionEnds = [];
  state.membership = null;
  state.memberDeletes = [];
  state.workspaceAccessDeletes = [];
  state.groupMemberDeletes = [];
  state.membershipCount = 1;
  state.workspaceFindManyArgs = [];
  state.soleWorkspaces = [];
  state.hashedKeyUpdates = [];
  state.hashedKeysTurnedOff = 0;
  state.computers = [];
  state.computerRemovals = [];
  state.authKeyRevokes = [];
  state.auditMetadata = [];
  gateway.flushGatewayCache.mockClear();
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

  it("ends the live agent sessions the leaver started in this organization", async () => {
    state.membership = TARGET_MEMBERSHIP;
    state.liveSessionVaults = ["vault-1"];
    await removeMember("org-1", "user-t");
    expect(state.sessionEnds).toEqual([
      {
        where: {
          organizationId: "org-1",
          startedByUserId: "user-t",
          endedAt: null,
        },
        data: { endedAt: expect.any(Date) },
      },
    ]);
    expect(state.memberDeletes).toHaveLength(1);
  });

  it("removes the leaver's computers in this organization with the member row, one audit row a computer", async () => {
    state.membership = TARGET_MEMBERSHIP;
    state.computers = [
      { id: "computer-1", name: "Laptop" },
      { id: "computer-2", name: "Desktop" },
    ];
    await removeMember("org-1", "user-t");
    // Only computers, only theirs, only here, only live ones.
    expect(state.computerRemovals).toEqual([
      {
        where: {
          AND: [
            { userId: "user-t", vaultId: null },
            { organizationId: "org-1", deletedAt: null },
          ],
        },
        data: { deletedAt: expect.any(Date) },
      },
    ]);
    expect(state.authKeyRevokes).toEqual([
      {
        where: {
          organizationId: "org-1",
          identityId: { in: ["computer-1", "computer-2"] },
          revokedAt: null,
        },
        data: { revokedAt: expect.any(Date) },
      },
    ]);
    const row = (identityId: string, name: string) => ({
      identityId,
      name,
      kind: "computer",
      userId: "user-t",
      by: "system",
      reason: "member_removed",
    });
    expect(state.auditMetadata).toEqual(
      expect.arrayContaining([
        row("computer-1", "Laptop"),
        row("computer-2", "Desktop"),
      ]),
    );
    expect(state.memberDeletes).toHaveLength(1);
    // A computer has no vault: its organization is told.
    expect(gateway.flushGatewayCache).toHaveBeenCalledWith({
      organizationId: "org-1",
    });
  });

  it("a leaver with no computer writes no computer row and flushes no organization", async () => {
    state.membership = TARGET_MEMBERSHIP;
    await removeMember("org-1", "user-t");
    expect(state.authKeyRevokes).toEqual([]);
    expect(state.auditMetadata).toEqual([]);
    expect(gateway.flushGatewayCache).not.toHaveBeenCalled();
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

  it("deletes only the workspaces the leaver made and nobody else is on (13b), stripping the leaver's other bindings", async () => {
    // Since usage is bindings-only, the delete set is the workspaces created
    // by the leaver that they STILL hold
    // their own binding on (`some: { userId }`) and no one else holds one on
    // (`none` of another user's direct binding OR any group binding — group
    // rows have a null userId, caught by the groupId arm). The `some` arm is
    // what spares a workspace the leaver was removed from and an admin
    // adopted (zero bindings) from being destroyed. `sole-1` is one the
    // filter returns.
    state.membership = TARGET_MEMBERSHIP;
    state.soleWorkspaces = [{ id: "sole-1" }];

    await removeMember("org-1", "user-t");

    expect(state.workspaceFindManyArgs[0]).toMatchObject({
      where: {
        organizationId: "org-1",
        createdByUserId: "user-t",
        accessBindings: {
          some: { userId: "user-t" },
          none: {
            OR: [{ userId: { not: "user-t" } }, { groupId: { not: null } }],
          },
        },
      },
    });
    expect(workspaceService.deleteWorkspace).toHaveBeenCalledTimes(1);
    expect(workspaceService.deleteWorkspace).toHaveBeenCalledWith("sole-1");
    // The leaver's own binding on the surviving (shared) workspaces is still
    // stripped by the org-scoped deleteMany.
    expect(state.workspaceAccessDeletes[0]).toMatchObject({
      where: { userId: "user-t", workspace: { organizationId: "org-1" } },
    });
  });

  it("deletes nothing when the leaver's workspaces are all shared or admin-adopted", async () => {
    // The filter returns no workspaces, so shared workspaces, and a
    // binding-less workspace an admin adopted (`some: { userId }` fails), survive;
    // only the leaver's own binding on them is stripped, above.
    state.membership = TARGET_MEMBERSHIP;
    state.soleWorkspaces = [];

    await removeMember("org-1", "user-t");

    expect(workspaceService.deleteWorkspace).not.toHaveBeenCalled();
  });
});
