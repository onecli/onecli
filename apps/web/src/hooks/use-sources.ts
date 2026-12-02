"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { invalidateGatewayCache } from "@/lib/api/cache";
import {
  pair,
  status,
  unpair,
  type PairInput,
  type SourceProvider,
} from "@/lib/api/gateway-sources";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { list } from "@/lib/api/v2-sources";
import { retryUnlessRefused } from "@/lib/screens/refusals";
import { SOURCE_NAMES } from "@/lib/screens/sources/source-words";

interface ReadOptions {
  enabled?: boolean;
}

/**
 * The password managers paired with one vault
 * (`GET /v2/vaults/{id}/sources`). One page: a vault has one pairing for
 * each password manager at most. A panel that is closed asks nothing.
 */
export const useSources = (
  vaultId: string,
  { enabled = true }: ReadOptions = {},
) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.sources.list(vaultId),
    queryFn: async () => (await list(vaultId)).data,
    retry: retryUnlessRefused,
    enabled,
  });
};

/**
 * What the gateway says of one password manager on one vault: paired, and
 * reachable. Asked of the gateway, which is the one that knows. No retry:
 * "Check again" is the person's to press.
 */
export const useSourceStatus = (
  vaultId: string,
  provider: SourceProvider,
  { enabled = true }: ReadOptions = {},
) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.sources.status(vaultId, provider),
    queryFn: () => status(vaultId, provider),
    retry: false,
    enabled,
  });
};

/**
 * After a pairing or an unpairing: this vault's reads are asked again, and
 * the gateway drops what it cached for this vault, named by its id.
 */
const useRefreshSources = (vaultId: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return async () => {
    await queryClient.invalidateQueries({
      queryKey: queryKeys.v2.sources.vault(vaultId),
    });
    await invalidateGatewayCache(vaultId);
  };
};

/**
 * Pairs a password manager with the vault, on the gateway. What was typed
 * is dropped with the call: nothing of it reaches the cache, a toast or an
 * error. A failure is shown by the form that asked, so none is toasted.
 */
export const usePairSource = (vaultId: string) => {
  const refresh = useRefreshSources(vaultId);
  return useMutation({
    mutationFn: (input: PairInput) => pair(vaultId, input),
    // The variables hold what was typed.
    gcTime: 0,
    onSuccess: async (_answer, input) => {
      toast.success(`${SOURCE_NAMES[input.provider]} connected`);
      await refresh();
    },
  });
};

/** Removes the vault's pairing with a password manager, on the gateway. */
export const useUnpairSource = (vaultId: string) => {
  const refresh = useRefreshSources(vaultId);
  return useMutation({
    mutationFn: (provider: SourceProvider) => unpair(vaultId, provider),
    onSuccess: async (_answer, provider) => {
      toast.success(`${SOURCE_NAMES[provider]} disconnected`);
      await refresh();
    },
  });
};
