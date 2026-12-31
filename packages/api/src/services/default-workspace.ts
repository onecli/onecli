import { db } from "@onecli/db";
import { canUseVault, roleOf } from "../providers/access-check";
import { visibleWorkspacesWhere } from "./authorization-service";
import {
  findUserDefaultWorkspace,
  findUserFirstOrganizationId,
} from "./organization-service";

export interface DefaultWorkspace {
  id: string;
  organizationId: string;
}

/**
 * The default workspace a person can use, for a request that names none.
 * Every caller that picks a workspace for a person asks here, so the
 * session and the header-less fallback always name the same one.
 *
 *  1. The oldest workspace they created in their first organization, when
 *     they can still use it. This is the answer for everyone whose access
 *     was never taken away, and it is the answer it has always been.
 *  2. Otherwise the oldest workspace of their first organization they can
 *     use. That is a person who was taken off the one they created, and a
 *     person who joined an organization and created none: joining makes no
 *     vault, so they start on what is shared with them.
 *  3. Otherwise none. A member nothing is shared with has no vault.
 *
 * Creating a workspace does not give access to it. `findUserDefaultWorkspace`
 * alone answers by creator, so it must not pick the workspace of a request.
 */
export const findUsableDefaultWorkspace = async (
  userId: string,
): Promise<DefaultWorkspace | null> =>
  (await defaultWorkspaceForSignIn(userId))?.workspace ?? null;

/** A first sign-in needs to distinguish a vault the person made from one
 * shared with them. Keep that answer from the lookup we already make. */
export const defaultWorkspaceForSignIn = async (
  userId: string,
): Promise<{ workspace: DefaultWorkspace; own: boolean } | null> => {
  const created = await findUserDefaultWorkspace(userId);
  if (created && (await canUseVault(userId, created))) {
    return { workspace: created, own: true };
  }

  const organizationId =
    created?.organizationId ?? (await findUserFirstOrganizationId(userId));
  if (!organizationId) return null;
  const role = await roleOf(userId, organizationId);
  // Not an active member any more: nothing to fall back to.
  if (!role) return null;
  const usable = await db.workspace.findFirst({
    where: visibleWorkspacesWhere(userId, organizationId, role),
    select: { id: true, organizationId: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (!usable) return null;
  // The list above and the check below are two readings of one rule. The
  // check is the one every other entry point uses, so it has the last word.
  return (await canUseVault(userId, usable))
    ? { workspace: usable, own: false }
    : null;
};
