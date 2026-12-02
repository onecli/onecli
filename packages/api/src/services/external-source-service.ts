import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import {
  assertVaultAccess,
  type PageSlice,
  type VaultCaller,
} from "./vault-service";

// External sources are workspace-only (the model has no org scope columns), so
// this takes a plain workspaceId like agent-service rather than a TenantScope.
// The table is named `external_sources` (Prisma `VaultConnection`).
export const listExternalSources = async (workspaceId: string) =>
  db.vaultConnection.findMany({
    where: { workspaceId },
    select: {
      id: true,
      provider: true,
      status: true,
      name: true,
      lastConnectedAt: true,
    },
    orderBy: { createdAt: "desc" },
  });

export interface VaultSourceView {
  id: string;
  provider: string;
  /** The name the password manager gave the pairing, when it gave one. */
  name: string | null;
  status: string;
  lastConnectedAt: Date | null;
  createdAt: Date;
}

/**
 * What a source's row says of itself. The pairing data (`connection_data`,
 * sealed) is not in the select, so no caller of this file can answer it.
 */
const sourceSelect = {
  id: true,
  provider: true,
  name: true,
  status: true,
  lastConnectedAt: true,
  createdAt: true,
} satisfies Prisma.VaultConnectionSelect;

/**
 * One page of the password managers paired with one vault, newest first.
 *
 * The vault is checked first, as reading that vault is: `NOT_FOUND` outside
 * the caller's organization, `FORBIDDEN` when they cannot use it. The query
 * then names the vault and the organization again, so a row is read only
 * through the vault it belongs to.
 */
export const listVaultSources = async (
  caller: VaultCaller,
  vaultId: string,
  page: PageSlice<Prisma.VaultConnectionWhereInput>,
): Promise<VaultSourceView[]> => {
  await assertVaultAccess(caller, vaultId);
  return db.vaultConnection.findMany({
    where: {
      AND: [
        page.where,
        {
          workspaceId: vaultId,
          workspace: { organizationId: caller.organizationId },
        },
      ],
    },
    orderBy: page.orderBy,
    take: page.take,
    select: sourceSelect,
  });
};
