"use client";

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type UseQueryOptions,
} from "@tanstack/react-query";
import { useCallback } from "react";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import type { QueryKeys } from "@/lib/api/keys";
import { rowFromCachedLists } from "@/lib/api/row-from-cached-lists";
import {
  create,
  destroy,
  get,
  list,
  listDeleted,
  move,
  permissions,
  putPermissions,
  remove,
  renameItem,
  replaceValue,
  restore,
  setPlainHttp,
  type Item,
  type ItemDetails,
  type ItemPermissions,
  type NewKey,
  type PermissionsWrite,
} from "@/lib/api/v2-items";
import type { V2Page } from "@/lib/api/v2-client";
import { invalidateGatewayCache } from "@/lib/api/cache";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/** The cache key of one page of a vault's items: what `useVaultItems`
 *  reads, and what a prefetch of the vault fills. */
export const vaultItemsPageKey = (
  queryKeys: QueryKeys,
  vaultId: string,
  cursor: string | null,
) => [...queryKeys.v2.items.list(vaultId), cursor] as const;

/**
 * One page of a vault's items (`GET /v2/vaults/{id}/items`). The last page
 * of the SAME vault stays on screen while the next one loads. Another
 * vault's rows never do.
 */
export const useVaultItems = (vaultId: string, cursor: string | null) => {
  const queryKeys = useQueryKeys();
  const listKey = queryKeys.v2.items.list(vaultId);
  return useQuery<V2Page<Item>>({
    queryKey: vaultItemsPageKey(queryKeys, vaultId, cursor),
    queryFn: () => list(vaultId, cursor),
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[listKey.length - 1] === vaultId
        ? previous
        : undefined,
    retry: retryUnlessRefused,
  });
};

/** One item. Opened from a vault's Items list, its row draws the page on
 *  the click (how a key is sent and who added it fill in with the read). */
export const useItem = (id: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useQuery<ItemDetails>({
    queryKey: queryKeys.v2.items.detail(id),
    queryFn: () => get(id),
    placeholderData: () =>
      rowFromCachedLists<Item>(queryClient, queryKeys.v2.items.lists(), id),
    retry: retryUnlessRefused,
  });
};

/**
 * The read of the item an app connect just made, by the connection id the
 * connect window sent (an app item's id is its connection's id). When it
 * arrives, the vault lists and counts are asked for again, as after any
 * add.
 */
export const connectedItemQuery = (
  queryKeys: QueryKeys,
  id: string,
): UseQueryOptions<ItemDetails> => ({
  queryKey: queryKeys.v2.items.detail(id),
  queryFn: async ({ client }) => {
    const item = await get(id);
    await Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.v2.items.lists() }),
      client.invalidateQueries({ queryKey: queryKeys.v2.vaults.root() }),
    ]);
    return item;
  },
  retry: retryUnlessRefused,
});

/** What agents may do with one item (`GET /v2/items/{id}/permissions`). */
export const useItemPermissions = (id: string) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.permissions.detail(id),
    queryFn: () => permissions(id),
    retry: retryUnlessRefused,
  });
};

/**
 * What an item write makes stale: every item list and item (a move changes
 * two vaults), every permission (a move resets them) and the vaults, whose
 * rows count their items.
 */
const afterItemWrite = (queryClient: QueryClient, queryKeys: QueryKeys) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.items.root() }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.permissions.root(),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.vaults.root() }),
  ]);

/**
 * The three writes show their own refusals where they were made (the
 * person is looking there), so none of them toasts an error. The server
 * drops the changed vaults from the gateway itself, both of them on a
 * move: the screen calls `/v2` only.
 */
export const useMoveItem = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Item, Error, { id: string; vaultId: string }>({
    mutationFn: ({ id, vaultId }) => move(id, vaultId),
    onSuccess: async (moved) => {
      toast.success("Item moved");
      queryClient.setQueryData(queryKeys.v2.items.detail(moved.id), moved);
      await afterItemWrite(queryClient, queryKeys);
    },
  });
};

/**
 * Gives an item a new name. The refusal (a name another item in the vault
 * has) shows in the dialog: no toast for it. The answer is what is stored
 * now, so the page shows it without asking again, keeping the extras the
 * read gave (`sentAs`, `addedBy`); the lists are asked again. The vaults
 * are left alone: a rename changes no count.
 */
export const useRenameItem = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Item, Error, { id: string; name: string }>({
    mutationFn: ({ id, name }) => renameItem(id, name),
    onSuccess: async (renamed) => {
      toast.success("Item renamed");
      queryClient.setQueryData<ItemDetails>(
        queryKeys.v2.items.detail(renamed.id),
        (previous) => (previous ? { ...previous, ...renamed } : renamed),
      );
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.items.lists(),
      });
    },
  });
};

export interface CreateItemInput {
  vaultId: string;
  /** For the message only. */
  vaultName: string;
  key: NewKey;
  idempotencyKey: string;
}

/**
 * What every way into a vault does once the item is there (a key, an
 * account sign-in, an app connect): one toast, the item in the cache, and
 * the lists and the vaults' counts asked for again, so they show it
 * without a reload.
 */
export const useItemAdded = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useCallback(
    async (item: Item, vaultName: string) => {
      toast.success(`Added to ${vaultName}`);
      queryClient.setQueryData(queryKeys.v2.items.detail(item.id), item);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.items.lists(),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.vaults.root(),
        }),
      ]);
    },
    [queryClient, queryKeys],
  );
};

/**
 * Adds a key to a vault. Its input holds the key's value, so the finished
 * call is dropped from memory at once (`gcTime: 0`) and nothing of the
 * input is put in the query cache: only the API's answer is, and that has
 * no field for a value.
 */
export const useCreateItem = () => {
  const added = useItemAdded();
  return useMutation<Item, Error, CreateItemInput>({
    mutationFn: ({ vaultId, key, idempotencyKey }) =>
      create(vaultId, key, idempotencyKey),
    gcTime: 0,
    onSuccess: (made, { vaultName }) => added(made, vaultName),
  });
};

/**
 * After a delete only the lists and the vaults' counts are asked for
 * again. The item itself is not: the page that shows it is about to be
 * left, and asking would only fetch a 404.
 */
export const useDeleteItem = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: remove,
    onSuccess: async () => {
      toast.success("Item deleted");
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.items.lists(),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.vaults.root(),
        }),
      ]);
    },
  });
};

/**
 * A vault's deleted items (Recently deleted), the last deleted first, a
 * page at a time: each "Show more" adds the next page under the last.
 * Read only while the dialog is open. Restore and Delete forever refresh
 * every page loaded (the key is under `items.lists()`).
 */
export const useDeletedItems = (
  vaultId: string,
  { enabled = true }: { enabled?: boolean } = {},
) => {
  const queryKeys = useQueryKeys();
  return useInfiniteQuery<
    V2Page<Item>,
    Error,
    InfiniteData<V2Page<Item>, string | null>,
    ReturnType<typeof queryKeys.v2.items.deleted>,
    string | null
  >({
    queryKey: queryKeys.v2.items.deleted(vaultId),
    queryFn: ({ pageParam }) => listDeleted(vaultId, pageParam),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    retry: retryUnlessRefused,
    enabled,
  });
};

/**
 * Brings a deleted item back. It returns to the vault's list and counts,
 * with the permissions it had, so all of those are asked for again. A
 * refusal (a name clash, the vault) shows where it was pressed: no toast.
 */
export const useRestoreItem = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Item, Error, string>({
    mutationFn: restore,
    onSuccess: async (restored) => {
      toast.success(`${restored.name} restored`);
      queryClient.setQueryData(
        queryKeys.v2.items.detail(restored.id),
        restored,
      );
      await afterItemWrite(queryClient, queryKeys);
    },
  });
};

/**
 * Destroys a deleted item for good. Only Recently deleted shows it, so
 * only the lists are asked for again: the vault's counts never held it.
 */
export const useDestroyItem = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: destroy,
    onSuccess: async () => {
      toast.success("Item deleted forever");
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.items.lists(),
      });
    },
  });
};

export const useSaveItemPermissions = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<
    ItemPermissions,
    Error,
    { id: string; write: PermissionsWrite }
  >({
    mutationFn: ({ id, write }) => putPermissions(id, write),
    onSuccess: async (saved, { id }) => {
      toast.success("Permissions saved");
      // The answer is what is stored now: show it without asking again.
      queryClient.setQueryData(queryKeys.v2.permissions.detail(id), saved);
      // The item's row and page carry a summary of these.
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.items.root(),
      });
    },
  });
};

/**
 * Turns plain http on or off for one item. The refusal shows on the
 * switch, where it was flipped: no toast for it. The answer is what is
 * stored now, so the item shows it without asking again; its lists are
 * asked again. The API flushes the vault from the gateway itself, and the
 * flush here makes sure the next request sees the change.
 */
export const useSetItemPlainHttp = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Item, Error, { id: string; allowPlainHttp: boolean }>({
    mutationFn: ({ id, allowPlainHttp }) => setPlainHttp(id, allowPlainHttp),
    onSuccess: async (saved) => {
      toast.success(
        saved.allowPlainHttp
          ? "Plain HTTP allowed for this item"
          : "Plain HTTP turned off for this item",
      );
      queryClient.setQueryData(queryKeys.v2.items.detail(saved.id), saved);
      void invalidateGatewayCache(saved.vaultId);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.items.root(),
      });
    },
  });
};

export interface ReplaceItemValueInput {
  id: string;
  value: string;
  /** The version the person read, sent as If-Match. */
  version: number;
}

/**
 * Sets a key's value. Its input holds the value, so the finished call is
 * dropped from memory at once (`gcTime: 0`) and only the API's answer,
 * which has no field for a value, goes in the cache. The refusal shows in
 * the dialog: no toast for it. The API flushes the vault from the gateway
 * itself, and the flush here makes sure the next request sees it.
 */
export const useReplaceItemValue = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<ItemDetails, Error, ReplaceItemValueInput>({
    mutationFn: ({ id, value, version }) => replaceValue(id, value, version),
    gcTime: 0,
    onSuccess: async (saved) => {
      toast.success("Value replaced");
      queryClient.setQueryData(queryKeys.v2.items.detail(saved.id), saved);
      void invalidateGatewayCache(saved.vaultId);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.items.root(),
      });
    },
  });
};
