import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { NO_VAULT } from "../providers/access-check";
import type { AccessCheck } from "../providers/access-check";
import type { OrgRole } from "../providers";

const ROLES: readonly OrgRole[] = ["owner", "admin", "member"];

/**
 * A person's standing as their membership row states it, for tests. A
 * suspended member, a missing row and an unknown value all read as `null`.
 */
export const membershipRole = async (
  userId: string,
  organizationId: string,
): Promise<OrgRole | null> => {
  const membership = await db.organizationMember.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { role: true, status: true },
  });
  if (!membership || membership.status === "suspended") return null;
  return ROLES.find((role) => role === membership.role) ?? null;
};

const isAdmin = (role: OrgRole | null): boolean =>
  role === "owner" || role === "admin";

/** The rows that share a vault with a person, directly or by a group. */
const sharedWith = (userId: string) => [
  { userId },
  { group: { members: { some: { userId } } } },
];

/** A member's vaults: those shared with them, directly or by a group. */
const memberVaultsWhere = (userId: string, organizationId: string) => ({
  organizationId,
  OR: sharedWith(userId).map((row) => ({ accessBindings: { some: row } })),
});

/** Of these vaults, those where the person holds an owner row of their own. */
const ownedIds = async (
  userId: string,
  vaultIds: readonly string[],
): Promise<Set<string>> => {
  const rows = await db.workspaceAccess.findMany({
    where: { workspaceId: { in: [...vaultIds] }, userId, role: "owner" },
    select: { workspaceId: true },
  });
  return new Set(rows.map((r) => r.workspaceId));
};

/**
 * A stand-in access check for tests of shared code that need a build with
 * teams: standing comes from the membership row, an admin or owner may use
 * and manage every vault, a member needs a sharing row to use one and an
 * owner row of their own to manage one. The real one is not shared code
 * and has its own tests.
 */
export const membershipAccessCheck: AccessCheck = {
  roleOf: membershipRole,
  canUseVault: async (userId, vault) => {
    const role = await membershipRole(userId, vault.organizationId);
    if (!role) return false;
    if (isAdmin(role)) return true;
    // The same rule as the list below, asked about one vault.
    const found = await db.workspace.count({
      where: {
        id: vault.id,
        ...memberVaultsWhere(userId, vault.organizationId),
      },
    });
    return found > 0;
  },
  anotherOwnerOf: async (userId, organizationId) => {
    const owner = await db.organizationMember.findFirst({
      where: {
        organizationId,
        role: "owner",
        status: { not: "suspended" },
        userId: { not: userId },
      },
      select: { userId: true },
    });
    return owner?.userId ?? null;
  },
  seesOrgRules: async (userId, organizationId) =>
    isAdmin(await membershipRole(userId, organizationId)),
  usableVaultsWhere: (userId, organizationId, role) => {
    if (isAdmin(role)) return { organizationId };
    if (role === "member") return memberVaultsWhere(userId, organizationId);
    return { AND: [{ organizationId }, NO_VAULT] };
  },
  canManageVault: async (userId, vault) => {
    const role = await membershipRole(userId, vault.organizationId);
    if (!role) return false;
    if (isAdmin(role)) return true;
    return (await ownedIds(userId, [vault.id])).has(vault.id);
  },
  vaultsManagedBy: async (userId, role, vaultIds) =>
    isAdmin(role) ? new Set(vaultIds) : ownedIds(userId, vaultIds),
};

/**
 * Shares vaults with members, for a test that runs the stand-in above: a
 * member row lets a person use the vault, an owner row lets them manage it.
 */
export const shareVaults = (rows: Prisma.WorkspaceAccessCreateManyInput[]) =>
  db.workspaceAccess.createMany({ data: rows });
