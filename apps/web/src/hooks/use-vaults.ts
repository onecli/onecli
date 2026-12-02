"use client";

import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { keepPreviousWithin } from "@/lib/api/keep-previous";
import type { QueryKeys } from "@/lib/api/keys";
import { rowFromCachedLists } from "@/lib/api/row-from-cached-lists";
import type { V2Page } from "@/lib/api/v2-client";
import {
  create,
  get,
  list,
  personal,
  pick,
  remove,
  rename,
  type Vault,
} from "@/lib/api/v2-vaults";
import { retryUnlessRefused } from "@/lib/screens/refusals";

interface UseVaultsOptions {
  /** False holds the read back (the sidebar, until the URL's organization
   *  is known to be the person's). */
  enabled?: boolean;
  /** The organization to read, where the URL names none (`/account`). */
  orgId?: string;
}

/**
 * One page of the vaults the person can use (`GET /v2/vaults`). The last
 * page of the same organization stays on screen while the next search or
 * page loads, so the table does not blink to a skeleton on every key press.
 * The API hands it oldest first, so a new vault joins the end of the list,
 * not the top.
 */
export const useVaults = (
  q: string,
  cursor: string | null,
  { enabled = true, orgId }: UseVaultsOptions = {},
) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.vaults.list(q, cursor, orgId),
    queryFn: () => list({ q, cursor }, orgId),
    placeholderData: keepPreviousWithin(queryKeys.v2.root(orgId)),
    enabled,
  });
};

/** One vault the person can use (`GET /v2/vaults/{id}`). */
export const useVault = (
  id: string,
  { enabled = true }: UseVaultsOptions = {},
) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useQuery<Vault>({
    queryKey: queryKeys.v2.vaults.detail(id),
    queryFn: () => get(id),
    // Opened from a list (a card, the sidebar, search): its row draws the
    // header on the click while the vault's own read comes back.
    placeholderData: () =>
      rowFromCachedLists<Vault>(queryClient, queryKeys.v2.vaults.root(), id),
    retry: retryUnlessRefused,
    enabled,
  });
};

/** The one row of a page asked with `limit=1`, or null. */
const firstRow = (page: V2Page<Vault>): Vault | null => page.data[0] ?? null;

/**
 * The person's own personal vault (`GET /v2/vaults?personal=true`), or
 * null where they have none. The list hands vaults oldest first and a
 * member's personal vault is made when they join, so in a large
 * organization it can sit past the list's first page: the sidebar reads it
 * on its own then, to keep it first.
 */
export const usePersonalVault = ({
  enabled = true,
  orgId,
}: UseVaultsOptions = {}) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.vaults.personal(orgId),
    queryFn: () => personal(orgId),
    select: firstRow,
    enabled,
  });
};

/**
 * The first vaults whose name contains `q`, for a vault picker. The last
 * answer stays while the next search loads, so the list does not blink.
 */
export const useVaultPicker = (
  q: string,
  { enabled = true }: UseVaultsOptions = {},
) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.vaults.picker(q),
    queryFn: () => pick(q),
    placeholderData: keepPreviousWithin(queryKeys.v2.root()),
    enabled,
  });
};

/**
 * The three writes show their own refusals in the dialog that made them
 * (the person is looking at it), so none of them toasts an error. The
 * server drops a deleted vault's keys from the gateway itself: the screen
 * calls `/v2` only.
 */
const useVaultWrite = <TInput, TResult>(
  write: (input: TInput) => Promise<TResult>,
  done: string,
  remember?: (
    result: TResult,
    queryClient: QueryClient,
    queryKeys: QueryKeys,
  ) => void,
) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: write,
    onSuccess: async (result) => {
      toast.success(done);
      remember?.(result, queryClient, queryKeys);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.vaults.root(),
      });
    },
  });
};

/** A vault's own answer, kept as its page's first paint: the page it
 *  opens next (a new vault) draws at once. */
const rememberVault = (
  vault: Vault,
  queryClient: QueryClient,
  queryKeys: QueryKeys,
) =>
  queryClient.setQueryData<Vault>(queryKeys.v2.vaults.detail(vault.id), vault);

export const useCreateVault = () =>
  useVaultWrite<{ name: string; idempotencyKey: string }, Vault>(
    ({ name, idempotencyKey }) => create(name, idempotencyKey),
    "Vault created",
    rememberVault,
  );

export const useRenameVault = () =>
  useVaultWrite<{ id: string; name: string }, Vault>(
    ({ id, name }) => rename(id, name),
    "Vault renamed",
  );

export const useDeleteVault = () =>
  useVaultWrite<string, void>(remove, "Vault deleted");
