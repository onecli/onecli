"use client";

import { VaultGate } from "./vault-gate";
import { VaultServicesSkeleton } from "./vault-services-skeleton";
import { VaultServicesBody } from "./vault-services-body";

export interface VaultServicesScreenProps {
  orgId: string;
  vaultId: string;
}

/**
 * A vault's Services: the apps and keys in it, Add service, and a menu for
 * the recently deleted ones and the paired password managers. The page of
 * the list is in the URL (`?cursor=`). `?add=<app or host>` opens Add
 * service on arrival, on that app or with that host filled in: where the
 * short link an agent is given, when the vault lacks a service, lands.
 */
export const VaultServicesScreen = ({
  orgId,
  vaultId,
}: VaultServicesScreenProps) => (
  <VaultGate vaultId={vaultId} skeleton={<VaultServicesSkeleton />}>
    {(vault) => <VaultServicesBody orgId={orgId} vault={vault} />}
  </VaultGate>
);
