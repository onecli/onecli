import { db } from "@onecli/db";
import { parseCredential } from "../lib/credentials";
import { authenticateManagingKey } from "./managing-key-service";
import type { ManagingKeyPrincipal } from "./managing-key-service";
import { activeMembershipWhere } from "./organization-service";

/**
 * Whose an old `oc_` key is, for the few places that take one outside the
 * auth middleware: the install scripts and their bookkeeping.
 *
 * An old key is a managing key row that holds only its hash, found by the
 * hash of the whole token, as the auth middleware finds it. No key is
 * stored as it is, so a token with no such row is nobody's.
 */
export interface OldKeyOwner {
  userId: string;
  userEmail: string;
  /** The one workspace an `oc_` key reaches. null: an organization key. */
  workspaceId: string | null;
}

/**
 * The owner of a hashed old key. `null` when its person is no longer an
 * active member of the key's organization, or when the workspace it
 * reached is not in that organization any more. Both reads are fenced by
 * the organization in the query.
 */
const movedKeyOwner = async (
  key: ManagingKeyPrincipal,
): Promise<OldKeyOwner | null> => {
  const member = await db.organizationMember.findFirst({
    where: {
      userId: key.userId,
      organizationId: key.organizationId,
      ...activeMembershipWhere,
    },
    select: { userEmail: true },
  });
  if (!member) return null;
  if (key.legacyScope !== "workspace") {
    return {
      userId: key.userId,
      userEmail: member.userEmail,
      workspaceId: null,
    };
  }
  if (!key.legacyWorkspaceId) return null;
  const workspace = await db.workspace.findFirst({
    where: { id: key.legacyWorkspaceId, organizationId: key.organizationId },
    select: { id: true },
  });
  if (!workspace) return null;
  return {
    userId: key.userId,
    userEmail: member.userEmail,
    workspaceId: workspace.id,
  };
};

/** The owner of an old key, or `null` for a key no row answers to. */
export const findOldKeyOwner = async (
  key: string,
): Promise<OldKeyOwner | null> => {
  if (parseCredential(key)?.kind !== "legacy") return null;
  const moved = await authenticateManagingKey(key);
  return moved ? movedKeyOwner(moved) : null;
};
