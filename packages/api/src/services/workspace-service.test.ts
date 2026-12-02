import { beforeEach, describe, expect, it, vi } from "vitest";

// The listWorkspaces fallback test selects role checks so that arm is meaningful;
// pure-function suites below don't touch the db mock.
await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(true);
});

const state = vi.hoisted(() => ({
  workspaceWheres: [] as Record<string, unknown>[],
  workspaceSelects: [] as (Record<string, unknown> | undefined)[],
  workspaces: [] as Record<string, unknown>[],
}));

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    organizationMember: {
      findMany: async () => [{ organizationId: "org-1" }],
    },
    workspace: {
      findMany: async ({
        where,
        select,
      }: {
        where: Record<string, unknown>;
        select?: Record<string, unknown>;
      }) => {
        // The access check's own read of which vaults are personal: none
        // here (`access-check.test.ts` covers those).
        if ("personalUserId" in where) return [];
        state.workspaceWheres.push(where);
        state.workspaceSelects.push(select);
        return state.workspaces;
      },
    },
    secret: { groupBy: async () => [] },
    appConnection: { groupBy: async () => [] },
  },
}));

import {
  listWorkspaces,
  resolveWorkspaceOwner,
  sumWorkspaceResources,
} from "./workspace-service";
import { initAccessCheck, type AccessCheck } from "../providers/access-check";

const ORG_A = "org_a";
const ORG_B = "org_b";

describe("sumWorkspaceResources", () => {
  it("adds a workspace's own secrets and connections to what it inherits from its org", () => {
    const orgSecretCounts = new Map([[ORG_A, 5]]);
    const orgConnectionCounts = new Map([[ORG_A, 10]]);

    const total = sumWorkspaceResources(
      { organizationId: ORG_A, secretCount: 0, connectionCount: 0 },
      orgSecretCounts,
      orgConnectionCounts,
    );

    // 0 workspace-scoped + 5 global secrets + 10 org connections — the case from
    // the bug report, where the old workspace-only count showed "0".
    expect(total).toBe(15);
  });

  it("applies the org-inherited counts to every workspace in that org", () => {
    const orgSecretCounts = new Map([[ORG_A, 5]]);
    const orgConnectionCounts = new Map([[ORG_A, 10]]);

    const first = sumWorkspaceResources(
      { organizationId: ORG_A, secretCount: 1, connectionCount: 2 },
      orgSecretCounts,
      orgConnectionCounts,
    );
    const second = sumWorkspaceResources(
      { organizationId: ORG_A, secretCount: 0, connectionCount: 0 },
      orgSecretCounts,
      orgConnectionCounts,
    );

    expect(first).toBe(18); // 1 + 2 + 5 + 10
    expect(second).toBe(15); // 0 + 0 + 5 + 10
  });

  it("counts only a workspace's own resources when its org has nothing to inherit", () => {
    const total = sumWorkspaceResources(
      { organizationId: ORG_B, secretCount: 3, connectionCount: 4 },
      new Map([[ORG_A, 5]]),
      new Map([[ORG_A, 10]]),
    );

    // ORG_B is absent from both maps → inherited defaults to 0.
    expect(total).toBe(7);
  });
});

describe("resolveWorkspaceOwner", () => {
  const USER = "user_1";
  const OTHER = "user_2";

  it("marks the viewer's own workspace and uses the creator's name + email", () => {
    const owner = resolveWorkspaceOwner(
      {
        createdByUserId: USER,
        createdByUserEmail: "jane@acme.test",
        createdByUser: { name: "Jane Doe", email: "jane@acme.test" },
      },
      USER,
    );

    expect(owner).toEqual({
      name: "Jane Doe",
      email: "jane@acme.test",
      isCurrentUser: true,
    });
  });

  it("flags a workspace created by someone else as not the current user", () => {
    const owner = resolveWorkspaceOwner(
      {
        createdByUserId: OTHER,
        createdByUserEmail: "sam@acme.test",
        createdByUser: { name: "Sam Lee", email: "sam@acme.test" },
      },
      USER,
    );

    expect(owner).toEqual({
      name: "Sam Lee",
      email: "sam@acme.test",
      isCurrentUser: false,
    });
  });

  it("returns null for a legacy workspace with no recorded creator", () => {
    const owner = resolveWorkspaceOwner(
      { createdByUserId: null, createdByUserEmail: null, createdByUser: null },
      USER,
    );

    expect(owner).toBeNull();
  });

  it("falls back to the denormalized email when the creator's user row is gone", () => {
    const owner = resolveWorkspaceOwner(
      {
        createdByUserId: OTHER,
        createdByUserEmail: "ghost@acme.test",
        createdByUser: null,
      },
      USER,
    );

    expect(owner).toEqual({
      name: null,
      email: "ghost@acme.test",
      isCurrentUser: false,
    });
  });

  it("keeps a null name and uses the email when the creator has no name", () => {
    const owner = resolveWorkspaceOwner(
      {
        createdByUserId: USER,
        createdByUserEmail: "noname@acme.test",
        createdByUser: { name: null, email: "noname@acme.test" },
      },
      USER,
    );

    expect(owner).toEqual({
      name: null,
      email: "noname@acme.test",
      isCurrentUser: true,
    });
  });
});

// The list asks the access check which vaults the viewer sees and which
// they manage. These pin that it passes the check's answers through, keeps
// them inside the organization, and never widens them.
describe("listWorkspaces asks the access check", () => {
  const D = new Date("2026-01-01T00:00:00.000Z");
  const baseWorkspace = {
    name: "P",
    slug: "p",
    createdAt: D,
    organizationId: "org-1",
    createdByUserId: null,
    createdByUserEmail: null,
    createdByUser: null,
    _count: { agents: 0, secrets: 0, appConnections: 0 },
  };
  const managedAsked: { role: string | null; ids: readonly string[] }[] = [];
  let managed = new Set<string>();
  const check: AccessCheck = {
    roleOf: async () => "member",
    canUseVault: async () => true,
    anotherOwnerOf: async () => null,
    seesOrgRules: async () => false,
    usableVaultsWhere: (userId, organizationId, role) => ({
      from: "check",
      userId,
      organizationId,
      role,
    }),
    vaultsManagedBy: async (_userId, role, ids) => {
      managedAsked.push({ role, ids });
      return managed;
    },
  };

  beforeEach(() => {
    initAccessCheck(check);
    state.workspaceWheres = [];
    state.workspaceSelects = [];
    state.workspaces = [];
    managedAsked.length = 0;
    managed = new Set();
  });

  it("lists the check's vaults for the viewer's standing, inside the organization", async () => {
    await listWorkspaces("u1", "org-1", "member");
    expect(state.workspaceWheres[0]).toEqual({
      AND: [
        { organizationId: "org-1" },
        // No other person's personal vault, whatever the check answers.
        { OR: [{ personalUserId: null }, { personalUserId: "u1" }] },
        {
          from: "check",
          userId: "u1",
          organizationId: "org-1",
          role: "member",
        },
      ],
    });
  });

  it("the multi-org fallback asks each organization at the lowest standing", async () => {
    // No organization named: the defensive branch. It must never show more
    // than a plain member of each organization sees.
    await listWorkspaces("u1");
    expect(state.workspaceWheres[0]).toEqual({
      OR: [
        {
          AND: [
            { organizationId: "org-1" },
            { OR: [{ personalUserId: null }, { personalUserId: "u1" }] },
            {
              from: "check",
              userId: "u1",
              organizationId: "org-1",
              role: "member",
            },
          ],
        },
      ],
    });
  });

  it("reads no sharing row itself", async () => {
    await listWorkspaces("u1", "org-1", "member");
    expect(state.workspaceSelects[0]).not.toHaveProperty("accessBindings");
  });

  it("marks as manageable exactly the vaults the check names", async () => {
    state.workspaces = [
      { id: "p1", ...baseWorkspace },
      { id: "p2", ...baseWorkspace },
    ];
    managed = new Set(["p2"]);
    const list = await listWorkspaces("u1", "org-1", "member");
    expect(list.map((p) => [p.id, p.canManage])).toEqual([
      ["p1", false],
      ["p2", true],
    ]);
    expect(managedAsked).toEqual([{ role: "member", ids: ["p1", "p2"] }]);
  });

  it("a check that leaves management out: an admin manages all, a member none", async () => {
    initAccessCheck({ ...check, vaultsManagedBy: undefined });
    state.workspaces = [{ id: "p1", ...baseWorkspace }];
    const [asAdmin] = await listWorkspaces("u1", "org-1", "admin");
    expect(asAdmin?.canManage).toBe(true);
    const [asMember] = await listWorkspaces("u1", "org-1", "member");
    expect(asMember?.canManage).toBe(false);
  });
});
