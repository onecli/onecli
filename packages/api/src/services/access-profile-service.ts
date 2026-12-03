import { db, type Prisma } from "@onecli/db";
import { getItemLinkHooks } from "../providers/hooks/item-link-hooks";

/**
 * Access profiles: what a vault's agents may reach. The profile is hidden.
 * It never appears in a `/v2` name or answer.
 *
 * Every read here is fenced by `organizationId` in its own `WHERE`, with no
 * join to another table, so a caller from one organization can never read
 * another's rows.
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
 * (a new vault gets the default permissions of every item open to all
 * vaults). The nested write above
 * cannot call anything, so the call follows it. Without a build that
 * answers, nothing happens. Only `createVaultInTx` calls it.
 */
const vaultWasMade = (
  tx: Prisma.TransactionClient,
  organizationId: string,
  vaultId: string,
): Promise<void> =>
  getItemLinkHooks().vaultMade(tx, { organizationId, vaultId });

/**
 * What a caller says about a new vault. The organization and the access
 * profile are not the caller's to set: `createVaultInTx` writes both.
 */
export type NewVaultData = Omit<
  Prisma.WorkspaceUncheckedCreateInput,
  "organizationId" | "accessProfile"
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
  const vault = await tx.workspace.create({
    data: {
      ...data,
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

/** The link between a vault and its profile, in the caller's organization. */
export const findVaultProfileLink = async (
  organizationId: string,
  vaultId: string,
) =>
  db.accessProfileVault.findFirst({
    where: { organizationId, vaultId },
    select: { profileId: true, vaultId: true, organizationId: true },
  });

/** A profile by id, in the caller's organization. */
export const findAccessProfile = async (
  organizationId: string,
  profileId: string,
) =>
  db.accessProfile.findFirst({
    where: { organizationId, id: profileId },
    select: { id: true, organizationId: true },
  });

/** The profile an agent is attached to, in the caller's organization. */
export const findAgentProfile = async (
  organizationId: string,
  agentId: string,
) =>
  db.agentProfile.findFirst({
    where: { organizationId, agentId },
    select: { agentId: true, profileId: true, organizationId: true },
  });

/**
 * What a move record is about. The column is text; this is the closed set
 * the service reads and writes.
 */
export type DataMoveKind = "vault" | "secret" | "app_connection" | "rule";

/** What one old row became in the data move, in the caller's organization. */
export const listDataMoveTargets = async (
  organizationId: string,
  kind: DataMoveKind,
  sourceId: string,
) =>
  db.dataMoveOrigin.findMany({
    where: { organizationId, kind, sourceId },
    select: { targetId: true, runId: true },
    orderBy: { targetId: "asc" },
  });
