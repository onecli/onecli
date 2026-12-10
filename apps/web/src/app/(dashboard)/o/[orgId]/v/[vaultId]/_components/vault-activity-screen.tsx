"use client";

import { PageHeader } from "@dashboard/page-header";
import { ActivityLog } from "@/lib/screens/activity/activity-log";
import { VaultActivitySkeleton } from "./vault-activity-skeleton";
import { VaultGate } from "./vault-gate";

export interface VaultActivityScreenProps {
  orgId: string;
  vaultId: string;
}

/**
 * A vault's Activity: the requests waiting on the person, then the log of
 * every request agents made on the vault. The log's filters and page are
 * in the URL.
 */
export const VaultActivityScreen = ({
  orgId,
  vaultId,
}: VaultActivityScreenProps) => (
  <VaultGate vaultId={vaultId} skeleton={<VaultActivitySkeleton />}>
    {() => (
      <div className="flex flex-col gap-6">
        <PageHeader title="Activity" />
        <ActivityLog orgId={orgId} vaultId={vaultId} waiting />
      </div>
    )}
  </VaultGate>
);
