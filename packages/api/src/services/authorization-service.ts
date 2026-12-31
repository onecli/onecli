import { db, type Prisma } from "@onecli/db";
import { ServiceError } from "./errors";
import {
  canManageVault,
  canUseVault,
  roleAtLeast,
  roleOf,
  usableVaultsWhere,
} from "../providers/access-check";
import type { OrgRole } from "../providers";

export type { OrgRole };

/**
 * Refuse a person below `minimumRole` in an organization, and give back
 * their standing. The access check answers (`providers/access-check.ts`),
 * so every caller (requireOrgAdminContext, the team actions, route guards)
 * agrees with the API middleware. No standing, which is a non-member or a
 * suspended member, is refused first.
 */
export const requireStanding = async (
  userId: string,
  organizationId: string,
  minimumRole: OrgRole,
): Promise<OrgRole> => {
  const role = await roleOf(userId, organizationId);

  if (!role) {
    throw new ServiceError("FORBIDDEN", "Not a member of this organization");
  }

  if (!roleAtLeast(role, minimumRole)) {
    throw new ServiceError("FORBIDDEN", "Insufficient permissions");
  }

  return role;
};

// ── Which vaults a person may see, use and manage ─────────────────────────
// Shared code asks the access check (`providers/access-check.ts`) and never
// reads who a vault is shared with. What shared code adds is the fence:
// the vault's organization, and that the person is an active member of it.

/**
 * Prisma `where` fragment for the vaults a person may see in an
 * organization, given their standing there. The access check decides which
 * vaults; this keeps the answer inside the organization.
 *
 * Its callers must pass an `organizationId` the person is an ACTIVE member
 * of (every current caller resolves the standing first, and a suspended
 * member has none), so a suspended member's vaults are already out of
 * scope. No standing matches no vault.
 */
export const visibleWorkspacesWhere = (
  userId: string,
  organizationId: string,
  role: OrgRole | null,
): Prisma.WorkspaceWhereInput =>
  usableVaultsWhere(userId, organizationId, role);

/**
 * The vault's own organization, when the person is an active member of it.
 * Null for a vault outside the person's organizations, or one they were
 * suspended from, so callers can 404 without leaking that it exists.
 */
export const vaultInActiveOrg = async (
  userId: string,
  workspaceId: string,
): Promise<{ id: string; organizationId: string } | null> => {
  const workspace = await db.workspace.findFirst({
    where: {
      id: workspaceId,
      // Suspended members read as non-members here. This filter is what
      // keeps a suspended member out, whatever the check would answer.
      organization: {
        members: { some: { userId, status: { not: "suspended" } } },
      },
    },
    select: { organizationId: true },
  });
  return workspace
    ? { id: workspaceId, organizationId: workspace.organizationId }
    : null;
};

/**
 * Whether a person may ACCESS (use) a single vault: the access check's
 * answer, inside an active membership of the vault's organization. False
 * for vaults outside the person's organizations, so callers can 404
 * without leaking existence.
 */
export const canAccessWorkspace = async (
  userId: string,
  workspaceId: string,
): Promise<boolean> => {
  const vault = await vaultInActiveOrg(userId, workspaceId);
  if (!vault) return false;
  return canUseVault(userId, vault);
};

/**
 * Whether a person may MANAGE a single vault (rename, share, delete): the
 * access check's answer, inside an active membership of the vault's
 * organization. False for vaults outside the person's organizations.
 */
export const canManageWorkspace = async (
  userId: string,
  workspaceId: string,
): Promise<boolean> => {
  const vault = await vaultInActiveOrg(userId, workspaceId);
  if (!vault) return false;
  return canManageVault(userId, vault);
};
