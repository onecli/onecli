import type { AuthContext } from "../providers";
import { db } from "@onecli/db";
import { ServiceError } from "./errors";
import {
  canManageWorkspace,
  canAccessWorkspace,
} from "./authorization-service";

/**
 * The refusal a person gets on their own personal vault: nobody manages
 * one, its person included.
 */
export const PERSONAL_VAULT_NOT_MANAGED =
  "A personal vault cannot be renamed, deleted or shared.";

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
 * branch level with the two access predicates mocked.
 */
export const requireWorkspaceManagement = async (
  authCtx: Pick<AuthContext, "scope" | "workspaceId" | "userId">,
  targetId: string,
): Promise<void> => {
  if (authCtx.scope === "workspace" && authCtx.workspaceId !== targetId) {
    throw new ServiceError("NOT_FOUND", "Workspace not found");
  }
  if (await canManageWorkspace(authCtx.userId, targetId)) return;
  if (await canAccessWorkspace(authCtx.userId, targetId)) {
    // Only its own person can use a personal vault, so only they get here
    // with one. Anyone else got the 404 below.
    const vault = await db.workspace.findUnique({
      where: { id: targetId },
      select: { personalUserId: true },
    });
    if (vault?.personalUserId != null) {
      throw new ServiceError("FORBIDDEN", PERSONAL_VAULT_NOT_MANAGED);
    }
    throw new ServiceError(
      "FORBIDDEN",
      "You don't have permission to manage this workspace",
    );
  }
  throw new ServiceError("NOT_FOUND", "Workspace not found");
};
