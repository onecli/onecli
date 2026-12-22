"use client";

import { useVaultMachines } from "@/hooks/use-machines";
import { useAccessPlace } from "./access-tabs";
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
 *
 * The Machines tab's page needs only the address, so it is read beside the
 * vault, under the key the tab reads, and asked for once. The Users tab's
 * is not: only the vault's managers may read it, and who manages is the
 * vault's own answer.
 */
export const VaultAccessScreen = ({
  orgId,
  vaultId,
}: VaultAccessScreenProps) => {
  const { tab, cursor } = useAccessPlace();
  useVaultMachines(vaultId, cursor, { enabled: tab === "machines" });
  return (
    <VaultGate vaultId={vaultId} skeleton={<VaultAccessSkeleton />}>
      {(vault) => <VaultAccess orgId={orgId} vault={vault} />}
    </VaultGate>
  );
};
