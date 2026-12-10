"use client";

import { VaultGate } from "./vault-gate";
import { VaultOverviewSkeleton } from "./vault-overview-skeleton";
import { VaultOverview } from "./vault-overview";

export interface VaultOverviewScreenProps {
  orgId: string;
  vaultId: string;
}

/**
 * A vault's Overview: its name, image, menu and Share. Then, while no
 * agent session is live on it, how to start one. Four numbers, what waits
 * on the person (access requests, then held calls) with Allow and Deny,
 * the requests of the last 14 days by result, and the newest requests. Each part loads and
 * fails on its own, so the page never waits on the slowest.
 */
export const VaultOverviewScreen = ({
  orgId,
  vaultId,
}: VaultOverviewScreenProps) => (
  <VaultGate vaultId={vaultId} skeleton={<VaultOverviewSkeleton />}>
    {(vault) => <VaultOverview orgId={orgId} vault={vault} />}
  </VaultGate>
);
