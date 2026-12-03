import { db } from "@onecli/db";
import { logger } from "../lib/logger";
import { anotherOwnerOf } from "../providers/access-check";

const log = logger.child({ component: "account-deletion" });

/**
 * Clears what a departing user AUTHORED in organizations that outlive them,
 * so the rows stop naming the user before the user row goes. Shared, and
 * run on every build: the table is in the shared schema, every self-host
 * can hold such rows, and its key to `users` is RESTRICT, so a build that
 * skipped this could not delete the user at all.
 *
 * The rows are offers to join the organization: they belong to the
 * organization, not the person, so each is handed to another owner of that
 * organization rather than deleted. The stored author email is kept, so what
 * the rows show does not change. Runs after the user has left or deleted
 * every organization, so each remaining row sits in one the user no longer
 * belongs to, which always has an owner of its own. If one has none anyway,
 * the rows go: the account is still deleted.
 *
 * The handover never names the user being deleted: `anotherOwnerOf` never
 * answers with them.
 */
export const releaseAuthoredRows = async (userId: string): Promise<void> => {
  const offers = await db.invitation.findMany({
    where: { invitedById: userId },
    select: { organizationId: true },
    distinct: ["organizationId"],
  });

  for (const { organizationId } of offers) {
    const ownerId = await anotherOwnerOf(userId, organizationId);
    if (!ownerId) {
      log.error(
        { userId, organizationId },
        "organization has no owner to inherit authored rows; deleting them",
      );
      await db.invitation.deleteMany({
        where: { organizationId, invitedById: userId },
      });
      continue;
    }
    await db.invitation.updateMany({
      where: { organizationId, invitedById: userId },
      data: { invitedById: ownerId },
    });
  }
};
