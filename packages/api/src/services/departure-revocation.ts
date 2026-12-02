import { db } from "@onecli/db";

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
 * Its one read, `departingPersonalVaults`, picks the vaults that go with the
 * leaver: the same rows, read to find what only they could reach.
 */

/**
 * The vaults that go with `userId` when they leave `organizationId`:
 *   - their personal vault, always. It is theirs alone, and its key to the
 *     person refuses the deletion of their account while it stands;
 *   - the ones they created, still hold their own sharing row on, and that
 *     nobody else can use. A vault survives if anyone else can still reach
 *     it:
 *       - `some: { userId }`: the leaver still holds their own row. If an
 *         admin took them off their own vault, it is not theirs to delete:
 *         an admin uses it without a row, so it survives as the admin's.
 *       - `none: { OR: [...] }`: no row belongs to anyone else, neither
 *         another person's (`userId: { not }`) nor a group's
 *         (`groupId: { not: null }`, group rows have no user id, so this arm
 *         is what catches them).
 * Shared by the departure (the deletion) and the leave dialog (the "will be
 * permanently deleted" warning), so the warning always matches what happens.
 * Deleting a vault disconnects its agents and revokes their credentials
 * with it (`deleteWorkspaceContent`).
 */
export const departingPersonalVaults = async (
  organizationId: string,
  userId: string,
): Promise<{ id: string; name: string | null }[]> =>
  db.workspace.findMany({
    where: {
      organizationId,
      OR: [
        { personalUserId: userId },
        {
          createdByUserId: userId,
          accessBindings: {
            some: { userId },
            none: {
              OR: [{ userId: { not: userId } }, { groupId: { not: null } }],
            },
          },
        },
      ],
    },
    select: { id: true, name: true },
    orderBy: { createdAt: "asc" },
  });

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
  await db.managingKey.updateMany({
    where: { userId, organizationId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
};
