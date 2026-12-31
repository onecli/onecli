"use client";

import { useVault } from "@/hooks/use-vaults";
import type { Vault } from "@/lib/api/v2-vaults";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";

export interface VaultGateProps {
  vaultId: string;
  /** The page's own loading picture, drawn until the vault answers. */
  skeleton: React.ReactNode;
  /** The page, given the vault. */
  children: (vault: Vault) => React.ReactNode;
}

/**
 * Draws a vault's page once the vault has answered. A vault the API will
 * not answer for (not there, or not the person's) is "Not found",
 * whichever. Every page of a vault starts here, so they all refuse the
 * same way.
 */
export const VaultGate = ({ vaultId, skeleton, children }: VaultGateProps) => {
  const vault = useVault(vaultId);
  if (vault.isPending) return skeleton;
  if (vault.isError)
    return isNotYours(vault.error) ? (
      <ScreenNotFound />
    ) : (
      <ScreenError
        title="Could not load this vault"
        requestId={requestIdOf(vault.error)}
        onRetry={() => void vault.refetch()}
        retrying={vault.isFetching}
      />
    );
  return children(vault.data);
};
