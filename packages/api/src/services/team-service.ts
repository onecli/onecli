import { db } from "@onecli/db";
import { deleteWorkspace } from "./workspace-service";
import {
  endSessionsOfUserInOrgInTx,
  turnOffKeysInTx,
} from "./agent-session-end";
import { liveSessionWhere } from "./agent-session-live";
import { lockDevicesOf } from "./devices-lock";
import {
  departingSoleVaults,
  pauseDepartingMachinesInTx,
  removeDepartingDevicesInTx,
  revokeDepartingGrants,
} from "./departure-revocation";
import {
  recordAuditEvent,
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
} from "./audit-service";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import { logger } from "../lib/logger";
import type { KeyCreatedVia } from "./managing-key-service";
import {
  getTeamHooks,
  type SignOutOutcome,
} from "../providers/hooks/team-hooks";

/**
 * Whether a guarded write found no row: the row is gone, or it no longer
 * meets the condition the write carried (Prisma's P2025).
 */
export const isRowGone = (err: unknown): boolean =>
  typeof err === "object" &&
  err !== null &&
  "code" in err &&
  err.code === "P2025";

/** What `removeMember` says when the row is an owner's. */
export const OWNER_NOT_REMOVABLE = "The organization owner cannot be removed";

// Leaving an organization: what a departing member takes with them. Shared,
// because deleting an account leaves every organization the person shares
// with others, on every build. Listing members and an admin removing one are
// not here.

/**
 * Revoke the old API keys a user can no longer use after losing access in an
 * org. This is best-effort cleanup, not the gate: the authoritative check is
 * the request-time re-check (`canUseVault` of the access check), which denies
 * a key the moment its user loses access. On demotion the demoted admin's old
 * keys for workspaces they didn't create go (`workspaceScope: "non_owned"`); on
 * removal they lose the org entirely, so their old keys for every workspace in
 * it go (`"all"`). The old org key (an admin capability) goes in both cases.
 *
 * An old key is turned off, not deleted: its row is kept for the audit
 * trail. Keys the person made by name are not touched here: each call checks
 * the membership they act under.
 *
 * The demotion `"non_owned"` filter keys off `createdByUserId`,
 * so it can over-revoke a key for a workspace the demoted user was SHARED into and
 * could still use via its binding. That's a safe over-cleanup (never a leak).
 */
export const revokeKeysForLostAccess = async (
  organizationId: string,
  userId: string,
  userEmail: string,
  reason: "role_change" | "member_removed",
  workspaceScope: "non_owned" | "all",
): Promise<void> => {
  try {
    const count = await turnOffOldKeys(organizationId, userId, workspaceScope);

    if (count > 0) {
      await recordAuditEvent({
        organizationId,
        userId,
        userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.API_KEY,
        metadata: { reason, revokedCount: count },
      });
    }
  } catch (err) {
    // Best-effort: the membership change is the primary operation, and the
    // gateway/API re-check (canUseVault / user_can_manage_workspace)
    // already denies a key once its user loses access. Don't fail the role
    // change or removal if this cleanup errors — just log it.
    logger.error(
      { err, organizationId, userId, reason },
      "failed to revoke API keys after access change",
    );
  }
};

/**
 * Turn off the person's old keys in the organization: all of them, or all
 * but the ones tied to a workspace the person made. An old organization key
 * is tied to no workspace and always goes. Answers how many were turned off.
 */
const turnOffOldKeys = async (
  organizationId: string,
  userId: string,
  workspaceScope: "non_owned" | "all",
): Promise<number> => {
  const oldKeys = {
    organizationId,
    userId,
    createdVia: "migrated" satisfies KeyCreatedVia,
    revokedAt: null,
  };
  // The sessions a key started end with it, in one transaction, and the
  // gateway is told after it.
  const turnOff = async (
    where: Parameters<typeof turnOffKeysInTx>[1],
  ): Promise<number> => {
    const { count, endedSessionVaultIds } = await db.$transaction((tx) =>
      turnOffKeysInTx(tx, where, new Date()),
    );
    await Promise.all(
      endedSessionVaultIds.map((workspaceId) =>
        flushGatewayCache({ workspaceId }),
      ),
    );
    return count;
  };
  if (workspaceScope === "all") return turnOff(oldKeys);
  const made = await db.workspace.findMany({
    where: { organizationId, createdByUserId: userId },
    select: { id: true },
  });
  return turnOff({
    ...oldKeys,
    OR: [
      { legacyWorkspaceId: null },
      { legacyWorkspaceId: { notIn: made.map((w) => w.id) } },
    ],
  });
};

/**
 * The workspaces that `removeMember` will permanently DELETE when `userId` leaves
 * `organizationId`. See `departingSoleVaults` (`departure-revocation.ts`).
 */
export const findDeletableWorkspaces = departingSoleVaults;

/**
 * How many live agent sessions `removeMember` will end: the ones the person
 * started in this organization, and the ones their devices here started.
 */
export const countSessionsEndedByRemoval = (
  organizationId: string,
  userId: string,
): Promise<number> =>
  db.agentSession.count({
    where: {
      AND: [
        { organizationId },
        {
          OR: [
            { startedByUserId: userId },
            { startedByIdentity: { organizationId, userId } },
          ],
        },
        liveSessionWhere(new Date()),
      ],
    },
  });

export const removeMember = async (
  organizationId: string,
  targetUserId: string,
  options?: {
    /**
     * Also end the target's sign-in when the org owns it (admin-initiated
     * offboarding). Voluntary self-leave passes false — a user who chooses
     * to leave keeps their own login.
     */
    revokeIdentity?: boolean;
    /**
     * Also pause the machines the target connected (`departingMachines`),
     * audited as this person. Only a person removing a member by hand asks:
     * otherwise their machines keep working.
     */
    pauseMachinesBy?: { userId: string; userEmail: string };
  },
): Promise<SignOutOutcome> => {
  const membership = await db.organizationMember.findUnique({
    where: {
      organizationId_userId: { organizationId, userId: targetUserId },
    },
    select: {
      role: true,
      userEmail: true,
      user: { select: { externalAuthId: true } },
    },
  });

  if (!membership) {
    throw new Error("User is not a member of this organization");
  }

  if (membership.role === "owner") {
    throw new Error(OWNER_NOT_REMOVABLE);
  }

  // Ownership inputs must be computed BEFORE the membership row is deleted.
  const membershipCount = await db.organizationMember.count({
    where: { userId: targetUserId },
  });

  // Delete only the workspaces the leaver made and nobody else is on (same
  // set the leave-org dialog acknowledges, see findDeletableWorkspaces).
  const userWorkspaces = await findDeletableWorkspaces(
    organizationId,
    targetUserId,
  );

  for (const workspace of userWorkspaces) {
    await deleteWorkspace(workspace.id);
  }

  // The user is leaving the org entirely — revoke any remaining keys (keys for
  // their own workspaces are already gone with those workspaces above).
  await revokeKeysForLostAccess(
    organizationId,
    targetUserId,
    membership.userEmail,
    "member_removed",
    "all",
  );

  // Revoke the grants they hold in this organization (departure-revocation.ts).
  // Without this, re-inviting the user later would bring every old share back.
  await revokeDepartingGrants(organizationId, targetUserId);

  // The row may have become an owner since the read above. The delete
  // itself refuses that row, so an organization never loses an owner here.
  // The agent sessions they started here end with the row, and their
  // devices here are removed with it, in one transaction: a session never
  // reads live while its starter is gone.
  const goneVaultIds = userWorkspaces.map((workspace) => workspace.id);
  const pauseMachinesBy = options?.pauseMachinesBy;
  let ended: {
    sessionVaultIds: string[];
    devicesRemoved: boolean;
    pausedVaultIds: string[];
  };
  try {
    ended = await db.$transaction(async (tx) => {
      // First: a sign-in of theirs that crosses this either made its
      // device before, and it is removed below, or waits and then finds no
      // member.
      await lockDevicesOf(tx, { organizationId, userId: targetUserId });
      const now = new Date();
      const sessionVaultIds = await endSessionsOfUserInOrgInTx(
        tx,
        organizationId,
        targetUserId,
        now,
      );
      const devicesRemoved = await removeDepartingDevicesInTx(
        tx,
        { organizationId, userId: targetUserId },
        now,
      );
      const pausedVaultIds = pauseMachinesBy
        ? await pauseDepartingMachinesInTx(
            tx,
            { organizationId, userId: targetUserId },
            pauseMachinesBy,
            goneVaultIds,
            now,
          )
        : [];
      await tx.organizationMember.delete({
        where: {
          organizationId_userId: { organizationId, userId: targetUserId },
          role: { not: "owner" },
        },
      });
      return { sessionVaultIds, devicesRemoved, pausedVaultIds };
    });
  } catch (err) {
    if (isRowGone(err)) {
      throw new Error(OWNER_NOT_REMOVABLE);
    }
    throw err;
  }
  new Set([...ended.sessionVaultIds, ...ended.pausedVaultIds]).forEach(
    (workspaceId) => {
      flushGatewayCache({ workspaceId });
    },
  );
  // A device has no vault: its organization is told.
  if (ended.devicesRemoved) flushGatewayCache({ organizationId });

  // Best-effort sign-out AFTER the removal succeeded — never disable a login
  // for a removal that then failed.
  if (options?.revokeIdentity === false) return "skipped";
  return getTeamHooks().afterMemberRemoved({
    userId: targetUserId,
    externalAuthId: membership.user.externalAuthId,
    organizationId,
    membershipCount,
  });
};
