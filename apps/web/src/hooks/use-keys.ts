"use client";

import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { firstPage } from "@/lib/api/pagination";
import {
  confirm,
  create,
  list,
  revoke,
  type Key,
  type NewKey,
} from "@/lib/api/v2-keys";
import { isNotFound, retryUnlessRefused } from "@/lib/screens/refusals";

/**
 * The person's own API keys (`GET /v2/keys`), newest first, a page at a
 * time. "Show more" asks for the next page and adds it under the rows
 * already shown.
 */
export const useApiKeys = () => {
  const queryKeys = useQueryKeys();
  return useInfiniteQuery({
    queryKey: queryKeys.v2.apiKeys.list(),
    queryFn: ({ pageParam }) => list(pageParam),
    initialPageParam: firstPage(),
    getNextPageParam: (last) => last.nextCursor,
    retry: retryUnlessRefused,
  });
};

export interface CreateApiKeyInput {
  key: NewKey;
  /**
   * Given the key's own text, once. It goes to the caller's own state and
   * nowhere else: what this mutation returns, and so what the cache holds,
   * is the key's row without it.
   */
  reveal: (token: string) => void;
}

/**
 * Makes a key (`POST /v2/keys`). A refusal is shown by the dialog that
 * asked, so nothing is toasted on error.
 */
export const useCreateApiKey = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ key, reveal }: CreateApiKeyInput): Promise<Key> => {
      const { key: token, ...made } = await create(key);
      reveal(token);
      return made;
    },
    // Nothing of a finished call is kept once its dialog is gone.
    gcTime: 0,
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.apiKeys.root(),
      });
    },
  });
};

export interface RevokeApiKeyInput {
  id: string;
  /** Also revoke the auth keys this key made. */
  revokeAuthKeys: boolean;
}

/**
 * Turns a key off for good (`DELETE /v2/keys/{id}`). The API refuses the
 * key from its next call on. The gateway is not told: it never reads these
 * keys, so it holds nothing of them to drop. Agent sessions name the
 * person's live keys (`startedBy.yourKey`), so they are marked stale too, and asked
 * again where they show next. So are the identities: the auth keys this
 * key made may have gone with it. A 404 means the key was revoked elsewhere
 * since it was read: the same answers are stale, so they are asked again
 * too.
 */
export const useRevokeApiKey = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  const keysChanged = () =>
    Promise.all([
      queryClient.invalidateQueries({
        queryKey: queryKeys.v2.apiKeys.root(),
      }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.v2.identities.root(),
      }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.v2.agentSessions.root(),
        refetchType: "none",
      }),
    ]);
  return useMutation({
    mutationFn: ({ id, revokeAuthKeys }: RevokeApiKeyInput) =>
      revoke(id, { revokeAuthKeys }),
    onSuccess: async () => {
      toast.success("Key revoked");
      await keysChanged();
    },
    onError: async (error) => {
      if (isNotFound(error)) await keysChanged();
    },
  });
};

/**
 * "Confirm it's you" (`POST /v2/session/confirmation`). The password is
 * sent once and kept nowhere: the mutation's variables are dropped with it.
 */
export const useConfirmItsYou = () =>
  useMutation({
    mutationFn: (password: string) => confirm(password),
    gcTime: 0,
  });
