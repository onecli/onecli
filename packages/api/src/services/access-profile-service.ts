import type { Prisma } from "@onecli/db";
import { nextVaultColor } from "../lib/vault-colors";
import { getServiceLinkHooks } from "../providers/hooks/service-link-hooks";

/**
 * Access profiles: what a vault's agent sessions may reach. The profile is hidden.
 * It never appears in a `/v2` name or answer.
 *
 * This file makes them, with their vault. A profile is read where it is
 * needed, and each of those reads is fenced by `organizationId` in its own
 * `WHERE`.
 */

/**
 * The nested write that gives a new vault its profile and the link between
 * them. `createVaultInTx` below puts it into the vault's data as
 * `accessProfile`, so the vault, the profile and the link are written by
 * one statement: a vault can never exist without its profile.
 *
 * `organizationId` is the vault's own organization. The profile and the link
 * both carry it, so later reads are fenced without a join.
 */
export const vaultAccessProfileCreate = (
  organizationId: string,
): Prisma.AccessProfileVaultCreateNestedOneWithoutVaultInput => ({
  create: {
    organization: { connect: { id: organizationId } },
    profile: {
      create: { organization: { connect: { id: organizationId } } },
    },
  },
});

/**
 * Tells the build a vault was made, in the transaction that made it, so
 * the vault and what the build writes for it land together or not at all
 * (a new vault gets the default permissions of every service open to all
 * vaults). The nested write above
 * cannot call anything, so the call follows it. Without a build that
 * answers, nothing happens. Only `createVaultInTx` calls it.
 */
const vaultWasMade = (
  tx: Prisma.TransactionClient,
  organizationId: string,
  vaultId: string,
): Promise<void> =>
  getServiceLinkHooks().vaultMade(tx, { organizationId, vaultId });

/**
 * What a caller says about a new vault. The organization and the access
 * profile are not the caller's to set: `createVaultInTx` writes both.
 */
export type NewVaultData = Omit<
  Prisma.WorkspaceUncheckedCreateInput,
  "organizationId" | "accessProfile" | "color"
>;

/**
 * The one place the product makes a vault. It writes the vault with its
 * access profile and link, then tells the build, all in the caller's open
 * transaction. `tx` must be a transaction: on a plain client a build that
 * refuses would leave the vault behind.
 *
 * Nothing else may create a workspace row. `vault-create-scan.test.ts`
 * holds that, and names the one exception.
 */
export const createVaultInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  data: NewVaultData,
) => {
  // Its tile's colour: the one the organization's vaults use least. Two
  // vaults made in the same instant may take the same one, which only
  // costs a repeat.
  const used = await tx.workspace.findMany({
    where: { organizationId },
    select: { color: true },
  });
  const vault = await tx.workspace.create({
    data: {
      ...data,
      color: nextVaultColor(used.map((row) => row.color)),
      organizationId,
      accessProfile: vaultAccessProfileCreate(organizationId),
    },
    select: {
      id: true,
      name: true,
      slug: true,
      createdAt: true,
      organizationId: true,
    },
  });
  await vaultWasMade(tx, organizationId, vault.id);
  return vault;
};
