"use client";

import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { forgetStored } from "@/hooks/use-local-storage";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { keepPreviousWithin } from "@/lib/api/keep-previous";
import type { QueryKeys } from "@/lib/api/keys";
import { rowFromCachedLists } from "@/lib/api/row-from-cached-lists";
import {
  create,
  get,
  list,
  pick,
  remove,
  removeLogo,
  rename,
  setLogo,
  type Vault,
} from "@/lib/api/v2-vaults";
import { lastVaultKey } from "@/lib/last-vault";
import { preloadImage } from "@/lib/preload-image";
import { retryUnlessRefused } from "@/lib/screens/refusals";
import { useApiScope } from "@/providers/api-scope-provider";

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
 * Each write shows its own refusal where it was made (the dialog the person
 * is looking at, or the image's toast), so none of them toasts an error
 * here. The agent sessions are read again too: each one's answer carries
 * its vault's name and image. The server drops a deleted vault's keys from the
 * gateway itself: the screen calls `/v2` only.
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
      // Not waited on: a sessions list loading never holds up the write.
      void queryClient.invalidateQueries({
        queryKey: queryKeys.v2.agentSessions.root(),
      });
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

/** Said when a new vault was made but its picked image was not saved. */
const NEW_VAULT_IMAGE_NOT_SAVED =
  "The vault was created, but its image was not saved. Add it from the vault's page.";

/**
 * Makes a vault, then gives it the image picked for it, if any. The vault
 * is made either way: an image the API refuses is said in a toast, and
 * the vault opens with its initials.
 */
export const useCreateVault = () =>
  useVaultWrite<{ name: string; idempotencyKey: string; image?: File }, Vault>(
    async ({ name, idempotencyKey, image }) => {
      const vault = await create(name, idempotencyKey);
      if (!image) return vault;
      try {
        const { logoUrl } = await setLogo(vault.id, image);
        await preloadImage(logoUrl);
        return { ...vault, logoUrl };
      } catch {
        toast.error(NEW_VAULT_IMAGE_NOT_SAVED);
        return vault;
      }
    },
    "Vault created",
    rememberVault,
  );

export const useRenameVault = () =>
  useVaultWrite<{ id: string; name: string }, Vault>(
    ({ id, name }) => rename(id, name),
    "Vault renamed",
  );

/** Deletes a vault. This browser also forgets it as the vault last opened
 *  in the organization, so nothing links to a page that is gone. */
export const useDeleteVault = () => {
  const { organizationId } = useApiScope();
  return useVaultWrite<string, string>(
    async (id) => {
      await remove(id);
      return id;
    },
    "Vault deleted",
    (id, queryClient, queryKeys) => {
      if (organizationId) forgetStored(lastVaultKey(organizationId), id);
      // What waited on the vault is gone with it: the bell's reads.
      void queryClient.invalidateQueries({
        queryKey: queryKeys.v2.approvals.root(),
      });
    },
  );
};

/** A vault's new image (or none), kept as its page's answer at once: the
 *  page draws it before the lists read it again. */
const rememberLogo = (
  { id, logoUrl }: Pick<Vault, "id" | "logoUrl">,
  queryClient: QueryClient,
  queryKeys: QueryKeys,
) =>
  queryClient.setQueryData<Vault>(queryKeys.v2.vaults.detail(id), (vault) =>
    vault ? { ...vault, logoUrl } : vault,
  );

/**
 * A vault's image (`PUT /v2/vaults/{id}/logo`). It settles once the new
 * image is in the browser's cache, so the tile swaps to it with no blank
 * frame. A refusal is the caller's to show.
 */
export const useSetVaultLogo = () =>
  useVaultWrite<{ id: string; file: File }, Pick<Vault, "id" | "logoUrl">>(
    async ({ id, file }) => {
      const { logoUrl } = await setLogo(id, file);
      await preloadImage(logoUrl);
      return { id, logoUrl };
    },
    "Image updated",
    rememberLogo,
  );

/** Back to the lock or initials (`DELETE /v2/vaults/{id}/logo`). */
export const useRemoveVaultLogo = () =>
  useVaultWrite<string, Pick<Vault, "id" | "logoUrl">>(
    async (id) => {
      await removeLogo(id);
      return { id, logoUrl: null };
    },
    "Image removed",
    rememberLogo,
  );
