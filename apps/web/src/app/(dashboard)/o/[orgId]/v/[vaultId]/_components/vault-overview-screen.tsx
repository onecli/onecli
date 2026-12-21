"use client";

import { useOverviewFirstReads } from "./overview-reads";
import { VaultGate } from "./vault-gate";
import { VaultOverviewSkeleton } from "./vault-overview-skeleton";
import { VaultOverview } from "./vault-overview";

export interface VaultOverviewScreenProps {
  orgId: string;
  vaultId: string;
}

/**
 * A vault's Overview: its name, image, menu and Share. Then, while no
 * agent session is active on it, how to start one. Three numbers, what waits
 * on the person (held calls) with Approve and Deny, the requests of the
 * last 14 days by result, and the newest requests. Each part loads and
 * fails on its own, so the page never waits on the slowest. The parts that
 * need only the vault's id start beside the vault's read, not after it.
 */
export const VaultOverviewScreen = ({
  orgId,
  vaultId,
}: VaultOverviewScreenProps) => {
  useOverviewFirstReads(vaultId);
  return (
    <VaultGate vaultId={vaultId} skeleton={<VaultOverviewSkeleton />}>
      {(vault) => <VaultOverview orgId={orgId} vault={vault} />}
    </VaultGate>
  );
};
