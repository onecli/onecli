"use client";

import { skipToken, useQuery } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { apps, services, vaults } from "@/lib/api/v2-vault-pick";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/**
 * The reads behind a pick of a vault on a page whose URL names no
 * organization (the claim page, a connect link's pick), in the
 * organization the person picked. Refusals are shown on the page, so none
 * raises a toast.
 */

/** The vaults the person can use there. */
export const useVaultPick = (organizationId: string | undefined) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.vaultPick.vaults(organizationId ?? ""),
    // No organization, no read: the client refuses an empty one.
    queryFn: organizationId ? () => vaults(organizationId) : skipToken,
    retry: retryUnlessRefused,
  });
};

/** The first services of the vault picked, for the row of logos. No vault
 *  (a new one), no read. */
export const useVaultPickServices = (
  organizationId: string | undefined,
  vaultId: string | undefined,
) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.vaultPick.services(
      organizationId ?? "",
      vaultId ?? "",
    ),
    queryFn:
      organizationId && vaultId
        ? () => services(organizationId, vaultId)
        : skipToken,
    retry: retryUnlessRefused,
  });
};

/** The app catalogue there, for each app's mark and name. It changes
 *  little: read once a minute at most. */
export const useCatalogApps = (organizationId: string | undefined) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.vaultPick.apps(organizationId ?? ""),
    queryFn: organizationId ? () => apps(organizationId) : skipToken,
    retry: retryUnlessRefused,
    staleTime: 60_000,
  });
};
