import type { db } from "@onecli/db";

type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/**
 * Clears an organization's pending offers to join, inside the transaction
 * that deletes the organization. Shared, and run on every build: the table
 * is in the shared schema, any self-host can hold such rows, and it keeps a
 * foreign key to the organization, so a build that skipped this could not
 * delete the organization at all.
 */
export const deleteOrganizationPeopleRows = async (
  tx: Tx,
  organizationId: string,
): Promise<void> => {
  await tx.invitation.deleteMany({ where: { organizationId } });
};
