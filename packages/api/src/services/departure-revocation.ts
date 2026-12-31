import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import { turnOffKeysInTx } from "./agent-session-end";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  writeAuditRowOrThrow,
  writeSystemAuditRows,
} from "./audit-service";
import { ServiceError } from "./errors";
import { changeMachineInTx, removeDevicesInTx } from "./identity-service";

/**
 * What a person's departure from an organization takes away, on every build.
 *
 * When someone leaves (they are removed, they leave, or their account is
 * deleted), the grants they held in that organization go: their sharing rows
 * on other people's vaults and their group memberships. That is revocation.
 * It deletes the leaver's own grant rows, reads no grant to decide anything,
 * and grants nothing. It runs on every build, whatever is installed, so no
 * old grant can come back when the person is invited again or when more
 * features are turned on later.
 *
 * Its one read, `departingSoleVaults`, picks the vaults that go with the
 * leaver: the same rows, read to find what only they could reach.
 *
 * Their devices go too (`removeDepartingDevicesInTx`). A suspended member
 * keeps theirs, as they keep their keys: every call asks for the person's
 * standing, so a suspension stops both until it is lifted.
 */

/** The service the rows of a leaver's devices name as their writer. */
const DEPARTURE_SYSTEM_ACTOR = "departure";

/**
 * Removes the devices a person holds in the organization they are leaving:
 * they were removed from it, they left it, or their account is deleted
 * (which leaves each organization this way). Each device's key is revoked
 * and the agent sessions it started end, in this transaction, with one
 * audit row a device, all written in one statement: system rows, since the
 * departure removed them and nobody chose to. Ids and names only.
 *
 * This is the clean-up, never the fence: a device's key is refused on
 * every call once its person has no standing, whether or not this ran.
 *
 * True when a device was removed, for the caller to tell the gateway after
 * its commit. A device has no vault, so its organization is flushed.
 */
export const removeDepartingDevicesInTx = async (
  tx: Prisma.TransactionClient,
  leaver: { organizationId: string; userId: string },
  now: Date,
): Promise<boolean> => {
  const reason = "member_removed";
  const { deleted } = await removeDevicesInTx(tx, leaver, now);
  const written = await writeSystemAuditRows(
    tx,
    {
      organizationId: leaver.organizationId,
      action: AUDIT_ACTIONS.DELETE,
      resource: AUDIT_RESOURCES.DEVICE,
      status: AUDIT_STATUS.SUCCESS,
      source: AUDIT_SOURCE.API,
    },
    deleted.map((device) => ({
      workspaceId: null,
      metadata: {
        deviceId: device.id,
        name: device.name,
        userId: leaver.userId,
        by: "system",
        reason,
      },
    })),
    DEPARTURE_SYSTEM_ACTOR,
  );
  // Fail closed: no device is removed without its row.
  if (written !== deleted.length) {
    throw new ServiceError("FORBIDDEN", "Not allowed.");
  }
  return deleted.length > 0;
};

/**
 * The vaults that go with `userId` when they leave `organizationId`: the
 * ones they created, still hold their own sharing row on, and that nobody
 * else is on. A vault survives if it is shared with anyone else:
 *   - `some: { userId }`: the leaver still holds their own row. If an
 *     admin took them off their own vault, it is not theirs to delete:
 *     an admin uses it without a row, so it survives as the admin's.
 *   - `none: { OR: [...] }`: no row belongs to anyone else, neither
 *     another person's (`userId: { not }`) nor a group's
 *     (`groupId: { not: null }`, group rows have no user id, so this arm
 *     is what catches them).
 * Shared by the departure (the deletion) and the leave dialog (the "will be
 * permanently deleted" warning), so the warning always matches what happens.
 * Deleting a vault disconnects its agents and revokes their credentials
 * with it (`deleteWorkspaceContent`).
 */
export const departingSoleVaults = async (
  organizationId: string,
  userId: string,
): Promise<{ id: string; name: string | null }[]> =>
  db.workspace.findMany({
    where: {
      organizationId,
      createdByUserId: userId,
      accessBindings: {
        some: { userId },
        none: {
          OR: [{ userId: { not: userId } }, { groupId: { not: null } }],
        },
      },
    },
    select: { id: true, name: true },
    orderBy: { createdAt: "asc" },
  });

/** A machine a departing person connected, as the removal names it. */
export interface DepartingMachine {
  id: string;
  name: string;
  vaultId: string;
}

/**
 * The machines `userId` connected in `organizationId` that are live and not
 * paused, outside `goneVaultIds` (the vaults their removal deletes, whose
 * machines go with them). Ordered by name. A removal leaves them working
 * unless the person removing asks to pause them.
 */
export const departingMachines = async (
  client: Prisma.TransactionClient,
  organizationId: string,
  userId: string,
  goneVaultIds: readonly string[],
): Promise<DepartingMachine[]> => {
  const rows = await client.identity.findMany({
    where: {
      organizationId,
      createdByUserId: userId,
      deletedAt: null,
      disabledAt: null,
      vaultId: { not: null, notIn: [...goneVaultIds] },
    },
    select: { id: true, name: true, vaultId: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  return rows.flatMap((row) =>
    row.vaultId === null ? [] : [{ ...row, vaultId: row.vaultId }],
  );
};

/**
 * Pauses the machines `departingMachines` names, as a machine's own pause
 * does, each with its audit row by the person who removed the member, in
 * this transaction. Answers the vaults to tell the gateway after commit.
 */
export const pauseDepartingMachinesInTx = async (
  tx: Prisma.TransactionClient,
  leaver: { organizationId: string; userId: string },
  by: { userId: string; userEmail: string },
  goneVaultIds: readonly string[],
  now: Date,
): Promise<string[]> => {
  const { organizationId } = leaver;
  const machines = await departingMachines(
    tx,
    organizationId,
    leaver.userId,
    goneVaultIds,
  );
  for (const machine of machines) {
    const paused = await changeMachineInTx(
      tx,
      { id: machine.id, organizationId },
      { paused: true },
      now,
    );
    await writeAuditRowOrThrow(tx, {
      organizationId,
      workspaceId: machine.vaultId,
      userId: by.userId,
      userEmail: by.userEmail,
      action: AUDIT_ACTIONS.UPDATE,
      resource: AUDIT_RESOURCES.IDENTITY,
      status: AUDIT_STATUS.SUCCESS,
      source: AUDIT_SOURCE.API,
      metadata: {
        identityId: paused.id,
        name: paused.name,
        paused: true,
        reason: "member_removed",
      },
    });
  }
  return [...new Set(machines.map((machine) => machine.vaultId))];
};

/**
 * Delete the grants `userId` holds in `organizationId`: their sharing rows on
 * the organization's vaults and their group memberships there. Fenced to this
 * organization, so their grants in other organizations stay. The rows of the
 * vaults that went with them have already gone with those vaults.
 *
 * And turn off every managing key they hold in this organization, of every
 * kind (made by name, by sign-in, or moved from an old key). A key is
 * refused at use while its person has no membership, but a turned-off key
 * stays off: asked back, the person starts with no key. The rows are kept
 * for the audit trail, as a person's own revoke keeps them.
 */
export const revokeDepartingGrants = async (
  organizationId: string,
  userId: string,
): Promise<void> => {
  await db.workspaceAccess.deleteMany({
    where: { userId, workspace: { organizationId } },
  });
  await db.groupMember.deleteMany({
    where: { userId, group: { organizationId } },
  });
  // Each key goes off with the sessions it started, in one transaction.
  const { endedSessionVaultIds } = await db.$transaction((tx) =>
    turnOffKeysInTx(tx, { userId, organizationId }, new Date()),
  );
  await Promise.all(
    endedSessionVaultIds.map((workspaceId) =>
      flushGatewayCache({ workspaceId }),
    ),
  );
};
