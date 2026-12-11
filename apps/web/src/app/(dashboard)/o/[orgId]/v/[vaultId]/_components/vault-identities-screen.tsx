"use client";

import { VaultGate } from "./vault-gate";
import { VaultIdentities } from "./vault-identities";
import { VaultIdentitiesSkeleton } from "./vault-identities-skeleton";

export interface VaultIdentitiesScreenProps {
  orgId: string;
  vaultId: string;
}

/**
 * A vault's Identities: the identities made for it, then the computers of
 * the people who can use it. Each list's page is in the URL (`?cursor=`,
 * `?computers=`).
 */
export const VaultIdentitiesScreen = ({
  orgId,
  vaultId,
}: VaultIdentitiesScreenProps) => (
  <VaultGate vaultId={vaultId} skeleton={<VaultIdentitiesSkeleton />}>
    {(vault) => <VaultIdentities orgId={orgId} vault={vault} />}
  </VaultGate>
);
