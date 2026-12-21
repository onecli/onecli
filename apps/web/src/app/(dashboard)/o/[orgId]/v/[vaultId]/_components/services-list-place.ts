"use client";

import { useSearchParams } from "next/navigation";
import { useVaultServices } from "@/hooks/use-services";
import type { ServiceListFilter } from "@/lib/api/v2-services";
import { sourceProviderFrom } from "@/lib/screens/sources/source-providers";
import { serviceKindFrom } from "./service-kind-words";

/** Where a vault's Services list stands: its page, its kind, its secret
 *  manager (`?cursor=`, `?kind=`, `?source=`). */
export interface ServicesListPlace extends Required<ServiceListFilter> {
  cursor: string | null;
}

/** The Services list's place, read from the page's address. The screen
 *  and the page under it both read it here, so their reads cannot drift. */
export const useServicesListPlace = (): ServicesListPlace => {
  const params = useSearchParams();
  return {
    cursor: params.get("cursor") || null,
    kind: serviceKindFrom(params.get("kind")),
    source: sourceProviderFrom(params.get("source")),
  };
};

/** The page of a vault's services at `place`: the one read the list draws. */
export const useServicesListPage = (
  vaultId: string,
  { cursor, kind, source }: ServicesListPlace,
) => useVaultServices(vaultId, cursor, { kind, source });
