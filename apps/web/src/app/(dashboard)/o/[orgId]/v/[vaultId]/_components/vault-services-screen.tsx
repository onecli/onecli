"use client";

import { useRequestedServices } from "@/hooks/use-requested-services";
import { ServicePanel } from "@/lib/screens/services/service-panel";
import { VaultGate } from "./vault-gate";
import {
  useServicesListPage,
  useServicesListPlace,
} from "./services-list-place";
import { VaultServicesSkeleton } from "./vault-services-skeleton";
import { VaultServicesBody } from "./vault-services-body";

export interface VaultServicesScreenProps {
  orgId: string;
  vaultId: string;
}

/**
 * A vault's Services: the apps and keys in it, Add service, and a menu for
 * the recently deleted ones. The page of the list (`?cursor=`) and the
 * secret manager it is narrowed to (`?source=`) are in the URL.
 * `?add=<app or host>` opens Add service on arrival, on that app or with
 * that host filled in: where the short link an agent is given, when the
 * vault lacks a service, lands.
 *
 * What the person's agent asked for is read beside the vault, and the page
 * is drawn once both have answered: its card is in place when the page
 * lands, so the list under it never jumps. A server that refuses the read
 * (an older one has no such route) has asked for nothing.
 *
 * A service opens in its panel over the page (`?open=`). The panel is
 * drawn beside the vault's gate, not under it: it reads the service while
 * the vault is read, and an old link to a key that has since moved, from a
 * vault since deleted or no longer the person's, still follows the key to
 * its own vault.
 */
export const VaultServicesScreen = ({
  orgId,
  vaultId,
}: VaultServicesScreenProps) => {
  const place = useServicesListPlace();
  const { kind } = place;
  const requested = useRequestedServices(vaultId);
  // The list's page needs only the address: read beside the vault, under
  // the key the list reads, so it is asked for once.
  useServicesListPage(vaultId, place);
  const skeleton = <VaultServicesSkeleton kind={kind} />;
  return (
    <>
      <VaultGate vaultId={vaultId} skeleton={skeleton}>
        {(vault) =>
          requested.isPending ? (
            skeleton
          ) : (
            <VaultServicesBody
              orgId={orgId}
              vault={vault}
              requested={requested.data ?? []}
            />
          )
        }
      </VaultGate>
      <ServicePanel orgId={orgId} vaultId={vaultId} />
    </>
  );
};
