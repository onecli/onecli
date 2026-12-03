import { db } from "@onecli/db";
import { ServiceError } from "./errors";
import { MOVED_KEY_CREATED_VIA } from "./managing-key-service";

/**
 * The old key routes, which showed a person's key and replaced it.
 *
 * No key is stored as it is any more. An old `oc_` or `oc_org_` key is a
 * managing key row that holds only its hash, so its value cannot be shown,
 * and these routes make no key in its place. They answer 410 with the way
 * forward and write nothing.
 */

/** For a person whose old key is still live. */
export const KEY_MOVED_MESSAGE =
  "This key is now stored hashed, so it can no longer be shown or replaced " +
  "here. It keeps working. Make a new key by name in the dashboard under " +
  "Settings > API keys, or with POST /v2/keys from a signed-in session. " +
  "Revoke a key on that same page.";

/** For everyone else. */
export const KEY_ROUTE_GONE_MESSAGE =
  "This route no longer shows or makes a key. Make a key by name in the " +
  "dashboard under Settings > API keys, or with POST /v2/keys from a " +
  "signed-in session. Revoke a key on that same page.";

/** True when this person has a live old key that reaches this workspace. */
export const hasMovedKey = async (
  userId: string,
  workspaceId: string,
): Promise<boolean> => {
  const moved = await db.managingKey.findFirst({
    where: {
      userId,
      createdVia: MOVED_KEY_CREATED_VIA,
      legacyWorkspaceId: workspaceId,
      revokedAt: null,
    },
    select: { id: true },
  });
  return moved !== null;
};

/**
 * Answers 410, always. `workspaceId` is the workspace the request names,
 * when it names one: it only picks which of the two messages is given.
 */
export const refuseOldKeyRoute = async (
  userId: string,
  workspaceId: string | undefined,
): Promise<never> => {
  const moved = workspaceId ? await hasMovedKey(userId, workspaceId) : false;
  throw new ServiceError(
    "GONE",
    moved ? KEY_MOVED_MESSAGE : KEY_ROUTE_GONE_MESSAGE,
  );
};
