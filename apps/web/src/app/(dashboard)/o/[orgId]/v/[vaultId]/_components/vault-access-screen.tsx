"use client";

import { VaultAccess } from "./vault-access";
import { VaultAccessSkeleton } from "./vault-access-skeleton";
import { VaultGate } from "./vault-gate";

export interface VaultAccessScreenProps {
  orgId: string;
  vaultId: string;
}

/**
 * A vault's Access: who can use it, on the Users, Machines and Groups
 * tabs. The open tab (`?tab=`) and the page of the machines (`?cursor=`)
 * are in the URL.
 */
export const VaultAccessScreen = ({
  orgId,
  vaultId,
}: VaultAccessScreenProps) => (
  <VaultGate vaultId={vaultId} skeleton={<VaultAccessSkeleton />}>
    {(vault) => <VaultAccess orgId={orgId} vault={vault} />}
  </VaultGate>
);
