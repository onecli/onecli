"use client";

import { VaultGate } from "./vault-gate";
import { VaultSessionsSkeleton } from "./vault-sessions-skeleton";
import { VaultSessions } from "./vault-sessions";

export interface VaultSessionsScreenProps {
  orgId: string;
  vaultId: string;
}

/**
 * A vault's Agent sessions: the live ones, or the ones that are over, with
 * New agent session beside the search and in the empty list. Its half, its
 * search and its page are in the URL (`?status=`, `?q=`, `?cursor=`).
 */
export const VaultSessionsScreen = ({
  orgId,
  vaultId,
}: VaultSessionsScreenProps) => (
  <VaultGate vaultId={vaultId} skeleton={<VaultSessionsSkeleton />}>
    {(vault) => <VaultSessions orgId={orgId} vault={vault} />}
  </VaultGate>
);
