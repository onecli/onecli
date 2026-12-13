import { keyAllows, type AuthContext } from "../providers";
import { roleOf, vaultsManagedBy } from "../providers/access-check";
import { ServiceError } from "./errors";
import { canAccessWorkspace, vaultInActiveOrg } from "./authorization-service";

/** What the management answer reads of a caller. */
export type ManagementCaller = Pick<
  AuthContext,
  "scope" | "workspaceId" | "userId" | "permissions"
>;

/**
 * Which of these vaults the caller may manage (rename, delete, share). The
 * one place that decides it: `requireWorkspaceManagement` asks it for the
 * write, and the Vault answer's `canManage` asks it for the read, so the
 * field and the 403 cannot disagree.
 *
 * - A key that does not hold `manage` manages none.
 * - A key made for one workspace manages at most that one.
 * - Then the access check answers: an admin or owner, or whoever the build's
 *   check says manages the vault. No standing in the vault's organization
 *   manages none.
 *
 * `vaults` carry their own organization, read from their rows, and the
 * caller has already checked the person is an active member of it. One read
 * of the standing and one of the access check per organization, however many
 * vaults.
 */
export const manageableVaults = async (
  caller: ManagementCaller,
  vaults: readonly { id: string; organizationId: string }[],
): Promise<ReadonlySet<string>> => {
  if (caller.permissions && !keyAllows(caller.permissions, "manage")) {
    return new Set();
  }
  const byOrganization = new Map<string, string[]>();
  for (const vault of vaults) {
    if (caller.scope === "workspace" && caller.workspaceId !== vault.id) {
      continue;
    }
    const ids = byOrganization.get(vault.organizationId) ?? [];
    ids.push(vault.id);
    byOrganization.set(vault.organizationId, ids);
  }
  const managed = await Promise.all(
    [...byOrganization].map(async ([organizationId, ids]) => {
      const role = await roleOf(caller.userId, organizationId);
      if (!role) return [];
      return [...(await vaultsManagedBy(caller.userId, role, ids))];
    }),
  );
  return new Set(managed.flat());
};

/** The refusal for who can use a vault and may not manage it. */
export const cannotManageVault = (): ServiceError =>
  new ServiceError(
    "FORBIDDEN",
    "You don't have permission to manage this vault",
  );

/**
 * Gate a workspace-management action (rename / delete / edit shares). The access
 * check answers: an org admin or owner, or whoever the build's check says
 * manages the vault.
 * A *workspace-scoped* API key is further confined to its own workspace, so a leaked
 * key can't *manage* the user's sibling workspaces (this guards the management
 * surface only — the read routes are intentionally unchanged). On denial we
 * distinguish a caller who can *see* the workspace (403 — a clear "you can't
 * manage this") from one who can't (404 — no existence leak), not always 404.
 *
 * Lives in its own module so the 403-vs-404 policy can be unit-tested at the
 * branch level with the access predicates mocked.
 */
export const requireWorkspaceManagement = async (
  authCtx: ManagementCaller,
  targetId: string,
): Promise<void> => {
  if (authCtx.scope === "workspace" && authCtx.workspaceId !== targetId) {
    throw new ServiceError("NOT_FOUND", "Vault not found");
  }
  // The vault's own organization, and only when the person is an active
  // member of it: a suspended member and a stranger both stop here.
  const vault = await vaultInActiveOrg(authCtx.userId, targetId);
  if (!vault) throw new ServiceError("NOT_FOUND", "Vault not found");
  if ((await manageableVaults(authCtx, [vault])).has(targetId)) return;
  if (await canAccessWorkspace(authCtx.userId, targetId)) {
    throw cannotManageVault();
  }
  throw new ServiceError("NOT_FOUND", "Vault not found");
};
