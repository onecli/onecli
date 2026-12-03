import { beforeEach, describe, expect, it, vi } from "vitest";

// The default access check is what a build with no check of its own runs
// on, so this file selects the default slot answers.
await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(false);
});

interface MemberRow {
  userId: string;
  organizationId: string;
  status: string;
  role: string;
}

const state = vi.hoisted(() => ({
  members: [] as MemberRow[],
  probes: [] as unknown[],
  // The person of each personal vault, by vault id. Any other id is no one's.
  personal: {} as Record<string, string>,
}));

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    workspace: {
      findUnique: async (args: { where: { id: string } }) => ({
        personalUserId: state.personal[args.where.id] ?? null,
      }),
      // Applies the `where` the code sends: the ids asked about that are
      // someone's personal vault.
      findMany: async (args: {
        where: { id: { in: string[] }; personalUserId: { not: null } };
      }) =>
        args.where.id.in
          .filter((id) => state.personal[id] !== undefined)
          .map((id) => ({ id })),
    },
    organizationMember: {
      // Applies the `where` the code sends, so a query that dropped its
      // organization or its status filter would answer differently here.
      findFirst: async (args: {
        where: {
          userId: string | { not: string };
          organizationId: string;
          status?: { not: string };
          role?: string;
        };
      }) => {
        state.probes.push(args.where);
        const { userId, organizationId, status, role } = args.where;
        return (
          state.members.find(
            (m) =>
              (typeof userId === "string"
                ? m.userId === userId
                : m.userId !== userId.not) &&
              m.organizationId === organizationId &&
              (status === undefined || m.status !== status.not) &&
              (role === undefined || m.role === role),
          ) ?? null
        );
      },
    },
  },
}));

import {
  NO_VAULT,
  anotherOwnerOf,
  canManageVault,
  canUseVault,
  getAccessCheck,
  initAccessCheck,
  type AccessCheck,
  ownerOfOwnOrganization,
  roleAtLeast,
  roleOf,
  seesOrgRules,
  usableVaultsWhere,
  vaultsManagedBy,
} from "./access-check";

const VAULT = { id: "vault-1", organizationId: "org-1" };
const FOREIGN_VAULT = { id: "vault-9", organizationId: "org-9" };

beforeEach(() => {
  state.members = [
    // u-1 is a plain member by its row. The default still reads it as owner.
    {
      userId: "u-1",
      organizationId: "org-1",
      status: "active",
      role: "member",
    },
    {
      userId: "u-susp",
      organizationId: "org-1",
      status: "suspended",
      role: "owner",
    },
    { userId: "u-9", organizationId: "org-9", status: "active", role: "owner" },
  ];
  state.probes = [];
  state.personal = {};
  initAccessCheck(null);
});

describe("the default access check: owner of the own organization", () => {
  it("is what the slot answers with when the build passes none", () => {
    expect(getAccessCheck()).toBe(ownerOfOwnOrganization);
  });

  it("an active member is the owner of their organization", async () => {
    await expect(roleOf("u-1", "org-1")).resolves.toBe("owner");
  });

  it("the same person has no standing in another organization", async () => {
    await expect(roleOf("u-1", "org-9")).resolves.toBeNull();
  });

  it("a suspended member has no standing", async () => {
    await expect(roleOf("u-susp", "org-1")).resolves.toBeNull();
  });

  it("a person with no membership has no standing", async () => {
    await expect(roleOf("nobody", "org-1")).resolves.toBeNull();
  });

  it("an active member may use the vaults of their organization", async () => {
    await expect(canUseVault("u-1", VAULT)).resolves.toBe(true);
  });

  it("nobody may use a vault of an organization they are not in", async () => {
    await expect(canUseVault("u-1", FOREIGN_VAULT)).resolves.toBe(false);
    await expect(canUseVault("nobody", VAULT)).resolves.toBe(false);
  });

  it("a suspended member may use no vault", async () => {
    await expect(canUseVault("u-susp", VAULT)).resolves.toBe(false);
  });

  it("every read names the person, the organization and the status", async () => {
    await roleOf("u-1", "org-1");
    await canUseVault("u-1", VAULT);
    expect(state.probes).toEqual([
      { userId: "u-1", organizationId: "org-1", status: { not: "suspended" } },
      { userId: "u-1", organizationId: "org-1", status: { not: "suspended" } },
    ]);
  });

  it("names another active owner of the same organization from the rows", async () => {
    // Not an access decision: who inherits a leaving person's rows. An
    // organization that already holds several people keeps handing them on.
    state.members.push({
      userId: "u-boss",
      organizationId: "org-1",
      status: "active",
      role: "owner",
    });
    await expect(anotherOwnerOf("u-1", "org-1")).resolves.toBe("u-boss");
    expect(state.probes.at(-1)).toEqual({
      organizationId: "org-1",
      role: "owner",
      status: { not: "suspended" },
      userId: { not: "u-1" },
    });
  });

  it("names nobody when the only other owner is suspended, is the person, or is elsewhere", async () => {
    // u-susp is a suspended owner of org-1, u-9 owns another organization.
    await expect(anotherOwnerOf("u-1", "org-1")).resolves.toBeNull();
    state.members.push({
      userId: "u-boss",
      organizationId: "org-1",
      status: "active",
      role: "owner",
    });
    await expect(anotherOwnerOf("u-boss", "org-1")).resolves.toBeNull();
  });

  it("shows nobody the details of the organization's rules", async () => {
    // "Owner" by the default must not show a member more than before.
    await expect(roleOf("u-1", "org-1")).resolves.toBe("owner");
    await expect(seesOrgRules("u-1", "org-1")).resolves.toBe(false);
    state.members.push({
      userId: "u-boss",
      organizationId: "org-1",
      status: "active",
      role: "owner",
    });
    await expect(seesOrgRules("u-boss", "org-1")).resolves.toBe(false);
  });
});

// The default's vault lists and management: exactly the public build's
// answer. Its one active member is the owner and reaches and manages every
// vault of their organization. A non-member, a suspended member and a vault
// of another organization get nothing. Each refusal has the owner's
// success beside it as its control, so a gate that refused everyone would
// fail here too.
describe("the default access check: vaults the owner may see and manage", () => {
  it("the owner sees every vault of their organization, and only it", async () => {
    const role = await roleOf("u-1", "org-1");
    expect(usableVaultsWhere("u-1", "org-1", role)).toEqual({
      AND: [
        { organizationId: "org-1" },
        { OR: [{ personalUserId: null }, { personalUserId: "u-1" }] },
        { organizationId: "org-1" },
      ],
    });
  });

  it("a non-member and a suspended member see no vault", async () => {
    for (const userId of ["nobody", "u-susp"]) {
      const role = await roleOf(userId, "org-1");
      expect(role).toBeNull();
      expect(usableVaultsWhere(userId, "org-1", role)).toEqual({
        AND: [
          { organizationId: "org-1" },
          { OR: [{ personalUserId: null }, { personalUserId: userId }] },
          NO_VAULT,
        ],
      });
    }
  });

  it("the owner's standing in one organization shows no vault of another", async () => {
    // u-1 owns org-1. Asked about org-9, they have no standing there.
    const role = await roleOf("u-1", "org-9");
    expect(usableVaultsWhere("u-1", "org-9", role)).toEqual({
      AND: [
        { organizationId: "org-9" },
        { OR: [{ personalUserId: null }, { personalUserId: "u-1" }] },
        NO_VAULT,
      ],
    });
    // And a standing passed in for the wrong organization still stays
    // inside the organization asked about.
    expect(usableVaultsWhere("u-1", "org-9", "owner")).toEqual({
      AND: [
        { organizationId: "org-9" },
        { OR: [{ personalUserId: null }, { personalUserId: "u-1" }] },
        { organizationId: "org-9" },
      ],
    });
  });

  it("the owner manages a vault of their organization", async () => {
    await expect(canManageVault("u-1", VAULT)).resolves.toBe(true);
  });

  it("a non-member, a suspended member and another organization's vault are refused", async () => {
    await expect(canManageVault("nobody", VAULT)).resolves.toBe(false);
    await expect(canManageVault("u-susp", VAULT)).resolves.toBe(false);
    await expect(canManageVault("u-1", FOREIGN_VAULT)).resolves.toBe(false);
  });

  it("marks every listed vault as the owner's, and none for no standing", async () => {
    const ids = ["vault-1", "vault-2"];
    const role = await roleOf("u-1", "org-1");
    await expect(vaultsManagedBy("u-1", role, ids)).resolves.toEqual(
      new Set(ids),
    );
    await expect(vaultsManagedBy("u-susp", null, ids)).resolves.toEqual(
      new Set(),
    );
  });
});

describe("the access check slot", () => {
  it("asks the installed check with the exact arguments", async () => {
    const check = {
      roleOf: vi.fn(async () => "member" as const),
      canUseVault: vi.fn(async () => false),
      anotherOwnerOf: vi.fn(async () => "u-7"),
      seesOrgRules: vi.fn(async () => true),
    };
    initAccessCheck(check);

    await expect(roleOf("u-2", "org-9")).resolves.toBe("member");
    expect(check.roleOf).toHaveBeenCalledWith("u-2", "org-9");

    // The installed check's answer is returned as it is: a refusal stays a
    // refusal, even for a person the default would let through.
    await expect(canUseVault("u-1", VAULT)).resolves.toBe(false);
    expect(check.canUseVault).toHaveBeenCalledWith("u-1", VAULT);

    await expect(anotherOwnerOf("u-1", "org-1")).resolves.toBe("u-7");
    expect(check.anotherOwnerOf).toHaveBeenCalledWith("u-1", "org-1");

    await expect(seesOrgRules("u-1", "org-1")).resolves.toBe(true);
    expect(check.seesOrgRules).toHaveBeenCalledWith("u-1", "org-1");
  });

  it("never returns a vault the caller did not ask about", async () => {
    initAccessCheck({
      ...ownerOfOwnOrganization,
      vaultsManagedBy: async () => new Set(["vault-1", "vault-extra"]),
    });
    await expect(
      vaultsManagedBy("u-1", "owner", ["vault-1", "vault-2"]),
    ).resolves.toEqual(new Set(["vault-1"]));
  });

  it("no standing reaches no vault, without asking the installed check", () => {
    const usable = vi.fn(() => ({ organizationId: "org-1" }));
    initAccessCheck({ ...ownerOfOwnOrganization, usableVaultsWhere: usable });
    expect(usableVaultsWhere("u-1", "org-1", null)).toEqual({
      AND: [
        { organizationId: "org-1" },
        { OR: [{ personalUserId: null }, { personalUserId: "u-1" }] },
        NO_VAULT,
      ],
    });
    expect(usable).not.toHaveBeenCalled();
  });

  it("goes back to the default on null", () => {
    initAccessCheck({
      roleOf: async () => null,
      canUseVault: async () => false,
      anotherOwnerOf: async () => null,
      seesOrgRules: async () => false,
    });
    initAccessCheck(null);
    expect(getAccessCheck()).toBe(ownerOfOwnOrganization);
  });
});

describe("an installed check that leaves a vault answer out", () => {
  // A build's check may give only the four required answers. Each vault
  // answer it leaves out falls to standing alone, which refuses everyone
  // below admin: never more than the public build answers.
  const memberCheck = {
    roleOf: async () => "member" as const,
    canUseVault: async () => true,
    anotherOwnerOf: async () => null,
    seesOrgRules: async () => false,
  };

  it("lists no vault for a member", () => {
    initAccessCheck(memberCheck);
    expect(usableVaultsWhere("u-1", "org-1", "member")).toEqual({
      AND: [
        { organizationId: "org-1" },
        { OR: [{ personalUserId: null }, { personalUserId: "u-1" }] },
        { AND: [{ organizationId: "org-1" }, NO_VAULT] },
      ],
    });
  });

  it("refuses a member the management of a vault", async () => {
    initAccessCheck(memberCheck);
    await expect(canManageVault("u-1", VAULT)).resolves.toBe(false);
  });

  it("marks no vault as a member's", async () => {
    initAccessCheck(memberCheck);
    await expect(
      vaultsManagedBy("u-1", "member", ["vault-1", "vault-2"]),
    ).resolves.toEqual(new Set());
  });

  // One answer left out at a time: the other two answer as widely as they
  // can, so only the fallback under test can refuse.
  const wide = {
    ...memberCheck,
    usableVaultsWhere: () => ({}),
    canManageVault: async () => true,
    vaultsManagedBy: async (
      _userId: string,
      _role: unknown,
      ids: readonly string[],
    ) => new Set(ids),
  } satisfies AccessCheck;

  /** `wide` with one answer taken out. */
  const without = (
    answer: "usableVaultsWhere" | "canManageVault" | "vaultsManagedBy",
  ): AccessCheck => {
    const check: AccessCheck = { ...wide };
    delete check[answer];
    return check;
  };

  it("without only usableVaultsWhere, a member still lists no vault", async () => {
    initAccessCheck(without("usableVaultsWhere"));
    expect(usableVaultsWhere("u-1", "org-1", "member")).toEqual({
      AND: [
        { organizationId: "org-1" },
        { OR: [{ personalUserId: null }, { personalUserId: "u-1" }] },
        { AND: [{ organizationId: "org-1" }, NO_VAULT] },
      ],
    });
    await expect(canManageVault("u-1", VAULT)).resolves.toBe(true);
  });

  it("without only canManageVault, a member still manages no vault", async () => {
    initAccessCheck(without("canManageVault"));
    await expect(canManageVault("u-1", VAULT)).resolves.toBe(false);
    await expect(
      vaultsManagedBy("u-1", "member", ["vault-1"]),
    ).resolves.toEqual(new Set(["vault-1"]));
  });

  it("without only vaultsManagedBy, a member is still marked as managing none", async () => {
    initAccessCheck(without("vaultsManagedBy"));
    await expect(
      vaultsManagedBy("u-1", "member", ["vault-1", "vault-2"]),
    ).resolves.toEqual(new Set());
    await expect(canManageVault("u-1", VAULT)).resolves.toBe(true);
  });

  it("gives an admin the organization's vaults, and only those asked about", async () => {
    initAccessCheck({ ...memberCheck, roleOf: async () => "admin" as const });
    expect(usableVaultsWhere("u-1", "org-1", "admin")).toEqual({
      AND: [
        { organizationId: "org-1" },
        { OR: [{ personalUserId: null }, { personalUserId: "u-1" }] },
        { organizationId: "org-1" },
      ],
    });
    await expect(canManageVault("u-1", VAULT)).resolves.toBe(true);
    await expect(vaultsManagedBy("u-1", "admin", ["vault-1"])).resolves.toEqual(
      new Set(["vault-1"]),
    );
  });
});

// A personal vault is its person's alone. These sit on the wrappers, so
// they hold whatever check a build installs: the widest one possible is
// installed for each, so only the fence can refuse.
describe("another person's personal vault", () => {
  const MINE = { id: "vault-mine", organizationId: "org-1" };
  const THEIRS = { id: "vault-theirs", organizationId: "org-1" };
  const everything = {
    roleOf: async () => "owner" as const,
    canUseVault: async () => true,
    anotherOwnerOf: async () => null,
    seesOrgRules: async () => true,
    usableVaultsWhere: () => ({}),
    canManageVault: async () => true,
    vaultsManagedBy: async (
      _userId: string,
      _role: unknown,
      ids: readonly string[],
    ) => new Set(ids),
  } satisfies AccessCheck;

  beforeEach(() => {
    state.personal = { [MINE.id]: "u-1", [THEIRS.id]: "u-2" };
  });

  it("is refused to an owner the check lets use every vault, and the person's own is not", async () => {
    initAccessCheck(everything);
    await expect(canUseVault("u-1", THEIRS)).resolves.toBe(false);
    // Controls: their own, and a vault that is no one's.
    await expect(canUseVault("u-1", MINE)).resolves.toBe(true);
    await expect(canUseVault("u-1", VAULT)).resolves.toBe(true);
  });

  it("is refused on the default check too", async () => {
    await expect(canUseVault("u-1", THEIRS)).resolves.toBe(false);
    await expect(canUseVault("u-1", MINE)).resolves.toBe(true);
  });

  it("is outside every list, whatever the check answers", () => {
    initAccessCheck(everything);
    expect(usableVaultsWhere("u-1", "org-1", "owner")).toEqual({
      AND: [
        { organizationId: "org-1" },
        { OR: [{ personalUserId: null }, { personalUserId: "u-1" }] },
        {},
      ],
    });
  });

  it("no personal vault is managed by anyone, its own person included", async () => {
    initAccessCheck(everything);
    await expect(canManageVault("u-1", THEIRS)).resolves.toBe(false);
    await expect(canManageVault("u-1", MINE)).resolves.toBe(false);
    // Control: a vault that is no one's is still managed.
    await expect(canManageVault("u-1", VAULT)).resolves.toBe(true);
    await expect(
      vaultsManagedBy("u-1", "owner", [MINE.id, THEIRS.id, VAULT.id]),
    ).resolves.toEqual(new Set([VAULT.id]));
  });
});

describe("roleAtLeast", () => {
  it("orders owner over admin over member", () => {
    expect(roleAtLeast("owner", "owner")).toBe(true);
    expect(roleAtLeast("owner", "admin")).toBe(true);
    expect(roleAtLeast("admin", "admin")).toBe(true);
    expect(roleAtLeast("admin", "member")).toBe(true);
    expect(roleAtLeast("member", "member")).toBe(true);
    expect(roleAtLeast("admin", "owner")).toBe(false);
    expect(roleAtLeast("member", "admin")).toBe(false);
    expect(roleAtLeast("member", "owner")).toBe(false);
  });

  it("no standing meets no minimum", () => {
    expect(roleAtLeast(null, "member")).toBe(false);
    expect(roleAtLeast(null, "admin")).toBe(false);
    expect(roleAtLeast(null, "owner")).toBe(false);
  });
});
