"use client";

import { useEffect } from "react";
import { skipToken, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { firstPage } from "@/lib/api/pagination";
import { apps, services, vaultsPage } from "@/lib/api/v2-vault-pick";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/**
 * The reads behind a pick of a vault on a page whose URL names no
 * organization (the claim page, a connect link's pick), in the
 * organization the person picked. Refusals are shown on the page, so none
 * raises a toast.
 */

/** The vaults the person can use there. The first page shows at once, and
 *  the rest are read on after it to the last page: the list answers the
 *  oldest first, so a newer vault is on a later page. A page that fails
 *  stops the reading, and the field shows the refusal. */
export const useVaultPick = (organizationId: string | undefined) => {
  const queryKeys = useQueryKeys();
  const query = useInfiniteQuery({
    queryKey: queryKeys.v2.vaultPick.vaults(organizationId ?? ""),
    // No organization, no read: the client refuses an empty one.
    queryFn: organizationId
      ? ({ pageParam }) => vaultsPage(organizationId, pageParam)
      : skipToken,
    initialPageParam: firstPage(),
    getNextPageParam: (last) => last.nextCursor,
    select: (read) => ({
      vaults: read.pages.flatMap((page) => page.data),
      // What a field starts on is chosen from here: later pages never
      // change a choice the person has already seen.
      firstPageVaults: read.pages[0]?.data ?? [],
      pagesRead: read.pages.length,
    }),
    retry: retryUnlessRefused,
  });
  const { hasNextPage, isFetching, isError, fetchNextPage } = query;
  // Each page read asks for the next one, even when it came back before a
  // render showed it was being read, and even when it held no vault.
  const pagesRead = query.data?.pagesRead ?? 0;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError) void fetchNextPage();
  }, [hasNextPage, isFetching, isError, fetchNextPage, pagesRead]);
  return query;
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
