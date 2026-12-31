"use client";

import { useSources } from "@/hooks/use-sources";
import { SecretManagers } from "@/lib/screens/sources/secret-managers";
import { VaultGate } from "./vault-gate";
import { VaultSecretManagersSkeleton } from "./vault-secret-managers-skeleton";

export interface VaultSecretManagersScreenProps {
  orgId: string;
  vaultId: string;
}

/**
 * A vault's Secret managers: where its keys can read their values from.
 * Its list needs only the vault's id, so it is read beside the vault, under
 * the key the page reads, and asked for once.
 */
export const VaultSecretManagersScreen = ({
  orgId,
  vaultId,
}: VaultSecretManagersScreenProps) => {
  useSources(vaultId);
  return (
    <VaultGate vaultId={vaultId} skeleton={<VaultSecretManagersSkeleton />}>
      {(vault) => <SecretManagers orgId={orgId} vault={vault} />}
    </VaultGate>
  );
};
