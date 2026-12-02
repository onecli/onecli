import { db } from "@onecli/db";
import { canUseVault, roleOf } from "../providers/access-check";
import { visibleWorkspacesWhere } from "./authorization-service";
import { findUserDefaultWorkspace } from "./organization-service";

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
 *  2. When they created one and can no longer use it (they were taken off
 *     it, or they left the organization and came back): the oldest
 *     workspace of that organization they can use.
 *  3. Otherwise none.
 *
 * A person who created no workspace gets none: rule 2 is only for a person
 * whose own default was refused.
 *
 * Creating a workspace does not give access to it. `findUserDefaultWorkspace`
 * alone answers by creator, so it must not pick the workspace of a request.
 */
export const findUsableDefaultWorkspace = async (
  userId: string,
): Promise<DefaultWorkspace | null> => {
  const created = await findUserDefaultWorkspace(userId);
  if (!created) return null;
  if (await canUseVault(userId, created)) return created;

  const role = await roleOf(userId, created.organizationId);
  // Not an active member any more: nothing to fall back to.
  if (!role) return null;
  const usable = await db.workspace.findFirst({
    where: visibleWorkspacesWhere(userId, created.organizationId, role),
    select: { id: true, organizationId: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (!usable) return null;
  // The list above and the check below are two readings of one rule. The
  // check is the one every other entry point uses, so it has the last word.
  return (await canUseVault(userId, usable)) ? usable : null;
};
