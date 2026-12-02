import { beforeEach, describe, expect, it, vi } from "vitest";

// The shared gates add the fence (the vault's organization, an active
// membership of it) and ask the access check the rest. These tests pin
// both halves: the fence is in the query, and the check's answer is
// passed through and never widened. The suite installs the build's answers
// the way a build with teams does, so the standing arm is exercised.
await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(true);
});

const state = vi.hoisted(() => ({
  membership: null as { role: string; status: string } | null,
  workspace: null as { organizationId: string } | null,
  workspaceProbes: [] as Record<string, unknown>[],
}));

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    organizationMember: {
      findUnique: async () => state.membership,
    },
    workspace: {
      findFirst: async (args: Record<string, unknown>) => {
        state.workspaceProbes.push(args);
        return state.workspace;
      },
      // The personal-vault read the gates make first: no vault here is
      // anyone's personal vault (`access-check.test.ts` covers those).
      findUnique: async () => ({ personalUserId: null }),
    },
  },
}));

import {
  requireStanding,
  visibleWorkspacesWhere,
  canAccessWorkspace,
  canManageWorkspace,
} from "./authorization-service";
import {
  NO_VAULT,
  initAccessCheck,
  type AccessCheck,
} from "../providers/access-check";
import { fixedAccessCheck } from "../testing/fixed-access-check";
import { membershipRole } from "../testing/membership-access-check";
import type { WorkspaceRef } from "../providers";

// A check whose vault answers the test controls, with standing read from
// the membership row. Records what it was asked.
const asked = { use: [] as WorkspaceRef[], manage: [] as WorkspaceRef[] };
const answers = { use: false, manage: false };
const controlled: AccessCheck = {
  roleOf: membershipRole,
  canUseVault: async (_userId, vault) => {
    asked.use.push(vault);
    return answers.use;
  },
  anotherOwnerOf: async () => null,
  seesOrgRules: async () => false,
  usableVaultsWhere: (_userId, organizationId) => ({
    marker: "from-check",
    organizationId,
  }),
  canManageVault: async (_userId, vault) => {
    asked.manage.push(vault);
    return answers.manage;
  },
};

beforeEach(() => {
  initAccessCheck(controlled);
  state.membership = null;
  state.workspace = null;
  state.workspaceProbes = [];
  asked.use = [];
  asked.manage = [];
  answers.use = false;
  answers.manage = false;
});

// requireStanding is the gate of server actions and route guards. It refuses
// first a person with no standing, then anyone below the minimum.
describe("requireStanding", () => {
  it("gives back the standing of a person who meets the minimum", async () => {
    state.membership = { role: "admin", status: "active" };
    await expect(requireStanding("u1", "org-1", "admin")).resolves.toBe(
      "admin",
    );
    state.membership = { role: "owner", status: "active" };
    await expect(requireStanding("u1", "org-1", "admin")).resolves.toBe(
      "owner",
    );
  });

  it("refuses a member below the minimum", async () => {
    state.membership = { role: "member", status: "active" };
    await expect(requireStanding("u1", "org-1", "admin")).rejects.toMatchObject(
      {
        code: "FORBIDDEN",
        message: "Insufficient permissions",
      },
    );
  });

  it("refuses an admin where only an owner may act", async () => {
    state.membership = { role: "admin", status: "active" };
    await expect(requireStanding("u1", "org-1", "owner")).rejects.toMatchObject(
      {
        code: "FORBIDDEN",
      },
    );
  });

  it("refuses a person with no standing, even at the lowest minimum", async () => {
    await expect(
      requireStanding("u1", "org-1", "member"),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Not a member of this organization",
    });
    state.membership = { role: "owner", status: "suspended" };
    await expect(
      requireStanding("u1", "org-1", "member"),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Not a member of this organization",
    });
  });
});

describe("visibleWorkspacesWhere", () => {
  // Every list also leaves out the personal vaults of other people.
  const fence = { OR: [{ personalUserId: null }, { personalUserId: "u1" }] };

  it("is the check's answer, inside the organization", () => {
    expect(visibleWorkspacesWhere("u1", "org-1", "member")).toEqual({
      AND: [
        { organizationId: "org-1" },
        fence,
        { marker: "from-check", organizationId: "org-1" },
      ],
    });
  });

  it("keeps the organization even when a check answers without it", () => {
    initAccessCheck({ ...controlled, usableVaultsWhere: () => ({}) });
    expect(visibleWorkspacesWhere("u1", "org-1", "admin")).toEqual({
      AND: [{ organizationId: "org-1" }, fence, {}],
    });
  });

  it("matches no vault for no standing, without asking the check", () => {
    const where = visibleWorkspacesWhere("u1", "org-1", null);
    expect(where).toEqual({
      AND: [{ organizationId: "org-1" }, fence, NO_VAULT],
    });
  });

  it("a check that leaves the question out: admins every vault, members none", () => {
    initAccessCheck(fixedAccessCheck("member"));
    expect(visibleWorkspacesWhere("u1", "org-1", "admin")).toEqual({
      AND: [{ organizationId: "org-1" }, fence, { organizationId: "org-1" }],
    });
    expect(visibleWorkspacesWhere("u1", "org-1", "member")).toEqual({
      AND: [
        { organizationId: "org-1" },
        fence,
        { AND: [{ organizationId: "org-1" }, NO_VAULT] },
      ],
    });
  });
});

// The fence both single-vault gates share: the vault must sit in an
// organization the person is an ACTIVE member of. Without it the check is
// never asked, so a check that would say yes cannot rescue them.
const FENCE = {
  organization: {
    members: { some: { userId: "u1", status: { not: "suspended" } } },
  },
};

describe.each([
  ["canAccessWorkspace", canAccessWorkspace, "use"],
  ["canManageWorkspace", canManageWorkspace, "manage"],
] as const)("%s", (_name, gate, kind) => {
  it("fences on an active membership of the vault's organization", async () => {
    await gate("u1", "p1");
    expect(state.workspaceProbes[0]).toMatchObject({
      where: { id: "p1", ...FENCE },
    });
  });

  it("is false outside the person's organizations, without asking the check", async () => {
    answers[kind] = true;
    await expect(gate("u1", "p1")).resolves.toBe(false);
    expect(asked[kind]).toEqual([]);
  });

  it("asks the check about the vault's own organization, and returns its answer", async () => {
    state.workspace = { organizationId: "org-1" };
    answers[kind] = true;
    await expect(gate("u1", "p1")).resolves.toBe(true);
    answers[kind] = false;
    await expect(gate("u1", "p1")).resolves.toBe(false);
    expect(asked[kind]).toEqual([
      { id: "p1", organizationId: "org-1" },
      { id: "p1", organizationId: "org-1" },
    ]);
  });
});

describe("canManageWorkspace with a check that leaves management out", () => {
  beforeEach(() => {
    state.workspace = { organizationId: "org-1" };
    initAccessCheck({ ...controlled, canManageVault: undefined });
  });

  it("lets an admin or owner manage", async () => {
    state.membership = { role: "admin", status: "active" };
    await expect(canManageWorkspace("u1", "p1")).resolves.toBe(true);
    state.membership = { role: "owner", status: "active" };
    await expect(canManageWorkspace("u1", "p1")).resolves.toBe(true);
  });

  it("refuses a member, and anyone with no standing", async () => {
    state.membership = { role: "member", status: "active" };
    await expect(canManageWorkspace("u1", "p1")).resolves.toBe(false);
    state.membership = { role: "owner", status: "suspended" };
    await expect(canManageWorkspace("u1", "p1")).resolves.toBe(false);
    state.membership = null;
    await expect(canManageWorkspace("u1", "p1")).resolves.toBe(false);
  });
});
