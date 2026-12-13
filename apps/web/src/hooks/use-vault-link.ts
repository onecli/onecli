"use client";

import { useQuery } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { vaultLinkReads } from "@/lib/api/vault-links";
import { readVaultLink, resolveVaultLink } from "@/lib/dashboard/vault-link";

/**
 * Where a short link (`/v/<vaultId>` and its query) goes, asked of `/v2`
 * once. No retry: a failed lookup reads as not found, and the person can
 * reload. The answer does not change while the page is open, so it is
 * never refetched.
 */
export const useVaultLink = (vaultId: string, params: URLSearchParams) => {
  const queryKeys = useQueryKeys();
  const query = params.toString();
  return useQuery({
    queryKey: queryKeys.v2.vaultLink(vaultId, query),
    queryFn: () =>
      resolveVaultLink(
        vaultId,
        readVaultLink(new URLSearchParams(query)),
        vaultLinkReads,
      ),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
};
