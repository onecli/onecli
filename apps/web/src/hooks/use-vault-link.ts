"use client";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import type { QueryKeys } from "@/lib/api/keys";
import { vaultLinkReads } from "@/lib/api/vault-links";
import {
  findLinkedVault,
  readVaultLink,
  resolveVaultLink,
} from "@/lib/dashboard/vault-link";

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

/**
 * A vault named by its id alone (the page an app's connect returns to,
 * which knows no organization): where it is and its name. Null when no
 * organization of the person answers for it. Every read on that page that
 * needs it shares this one.
 */
export const linkedVaultRead = (queryKeys: QueryKeys, vaultId: string) =>
  queryOptions({
    queryKey: queryKeys.v2.linkedVault(vaultId),
    queryFn: () => findLinkedVault(vaultId, vaultLinkReads),
    retry: false,
    staleTime: Infinity,
  });

/** `linkedVaultRead`, for the page to show. */
export const useLinkedVault = (vaultId: string | undefined) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    ...linkedVaultRead(queryKeys, vaultId ?? ""),
    enabled: !!vaultId,
    refetchOnWindowFocus: false,
  });
};
