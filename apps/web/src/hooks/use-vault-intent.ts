"use client";

import { useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { list as listItems } from "@/lib/api/v2-items";
import { get as getVault } from "@/lib/api/v2-vaults";
import { vaultItemsPageKey } from "./use-items";

/** How long a pointer rests on a vault link before its reads start: a
 *  sweep across the grid asks for nothing. */
export const VAULT_INTENT_MS = 80;

/** The handlers a vault link spreads, so its page's reads start on intent. */
export interface VaultIntentProps {
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onFocus: () => void;
}

/**
 * Starts a vault's two first reads (the vault, and its first page of
 * items) when the person shows they are about to open it: a pointer that
 * rests on its link, or the keyboard landing on it. Next has prefetched the
 * page itself; this fills the data the page asks for first, so it opens
 * with its rows instead of their skeleton.
 *
 * A fresh answer is never asked for twice (the client's `staleTime`), and
 * a refused read is not retried: the page's own read says why.
 */
export const useVaultIntent = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  const prefetch = useCallback(
    (vaultId: string) => {
      void queryClient.prefetchQuery({
        queryKey: queryKeys.v2.vaults.detail(vaultId),
        queryFn: () => getVault(vaultId),
        retry: false,
      });
      void queryClient.prefetchQuery({
        queryKey: vaultItemsPageKey(queryKeys, vaultId, null),
        queryFn: () => listItems(vaultId, null),
        retry: false,
      });
    },
    [queryClient, queryKeys],
  );

  return useCallback(
    (vaultId: string): VaultIntentProps => ({
      onPointerEnter: () => {
        cancel();
        timer.current = setTimeout(() => prefetch(vaultId), VAULT_INTENT_MS);
      },
      onPointerLeave: cancel,
      onFocus: () => prefetch(vaultId),
    }),
    [cancel, prefetch],
  );
};
