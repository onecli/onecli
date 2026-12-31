"use client";

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { useVault } from "@/hooks/use-vaults";
import {
  check,
  connect,
  disconnect,
  entries,
  get,
  list,
  type SourceCheckResult,
  type SourceConnectInput,
  type VaultSource,
} from "@/lib/api/v2-sources";
import { keepPreviousWithin } from "@/lib/api/keep-previous";
import { retryUnlessRefused } from "@/lib/screens/refusals";
import {
  isSourceProvider,
  sourceName,
} from "@/lib/screens/sources/source-providers";
import { checkResultOf } from "@/lib/screens/sources/source-words";

interface ReadOptions {
  enabled?: boolean;
}

/**
 * The secret managers connected to one vault
 * (`GET /v2/vaults/{id}/sources`). One page: a vault has one connection to
 * each secret manager at most. Not `enabled`, it asks nothing.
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

const NONE: VaultSource[] = [];

/**
 * The sources a key's value can be picked from: the vault's connected
 * ones this build has a picker for, and none for a person who cannot
 * manage the vault (only a manager may point a key at one). No vault (a
 * key that goes to no vault): none, and nothing is read.
 */
export const usePickableSources = (vaultId: string | undefined) => {
  const vault = useVault(vaultId ?? "", { enabled: vaultId !== undefined });
  const canManage = vaultId !== undefined && vault.data?.canManage === true;
  const sources = useSources(vaultId ?? "", { enabled: canManage });
  if (!canManage || !sources.data) return NONE;
  return sources.data.filter((source) => isSourceProvider(source.provider));
};

/**
 * One source with its live state (`GET /v2/sources/{id}`). No retry:
 * "Check again" is the person's to press. Coming back to the tab reads it
 * again: the gateway asks the provider at most once in 30 seconds and
 * never asks the person.
 */
export const useSource = (
  vaultId: string,
  sourceId: string,
  { enabled = true }: ReadOptions = {},
) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.sources.detail(vaultId, sourceId),
    queryFn: () => get(sourceId),
    retry: false,
    enabled,
  });
};

/** What a source holds under `parent`, filtered by `search`, page by page.
 *  Names only. */
export const useSourceEntries = (
  vaultId: string,
  sourceId: string,
  { parent, search }: { parent: string | null; search: string },
  { enabled = true }: ReadOptions = {},
) => {
  const queryKeys = useQueryKeys();
  const queryKey = queryKeys.v2.sources.entries(
    vaultId,
    sourceId,
    parent,
    search,
  );
  return useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }) =>
      entries(sourceId, {
        parent: parent ?? undefined,
        search: search || undefined,
        cursor: pageParam ?? undefined,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    // Every read reaches the provider, which counts it against the token's
    // rate. So never twice on its own: not on a failure, not on coming back
    // to the tab, and not on going back to a level seen a moment ago. "Try
    // again" is theirs to press.
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 5 * 60 * 1000,
    // The key without its search: a level keeps its rows while a search of
    // it loads. Another level's rows are never shown in its place.
    placeholderData: keepPreviousWithin(queryKey.slice(0, -1)),
    enabled,
  });
};

/** After a connect or a disconnect every source read of this vault is
 *  asked again: the list, each one's live state and what each holds. */
const useRefreshSources = (vaultId: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return () =>
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.sources.vault(vaultId),
    });
};

/**
 * Connects a secret manager to the vault. What was typed is dropped with
 * the call: nothing of it reaches the cache, a toast or an error. A failure
 * is shown by the form that asked, so none is toasted.
 */
export const useConnectSource = (vaultId: string) => {
  const refresh = useRefreshSources(vaultId);
  return useMutation({
    mutationFn: (input: SourceConnectInput) => connect(vaultId, input),
    // The variables hold what was typed.
    gcTime: 0,
    onSuccess: async (source) => {
      toast.success(`${sourceName(source.provider)} connected`);
      await refresh();
    },
  });
};

/** Removes one of the vault's connections. */
export const useDisconnectSource = (vaultId: string) => {
  const refresh = useRefreshSources(vaultId);
  return useMutation({
    mutationFn: (source: Pick<VaultSource, "id" | "provider">) =>
      disconnect(source.id),
    onSuccess: async (_answer, source) => {
      toast.success(`${sourceName(source.provider)} disconnected`);
      await refresh();
    },
  });
};

/**
 * Whether a picked reference can be read and sent. A refusal is a result
 * too, so the mutation answers one of the fixed results and never throws
 * for one the API words.
 */
export const useCheckSource = (sourceId: string) =>
  useMutation({
    mutationFn: async (ref: string): Promise<SourceCheckResult> => {
      try {
        await check(sourceId, ref);
        return "found";
      } catch (error) {
        return checkResultOf(error);
      }
    },
  });
