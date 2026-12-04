"use client";

import { useEffect } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { findInPages } from "@/lib/api/pagination";
import {
  confirm,
  create,
  list,
  revoke,
  type Key,
  type NewKey,
} from "@/lib/api/v2-keys";
import {
  ARRIVAL_POLL_MS,
  ARRIVAL_SCAN_PAGES,
  usePollUntilFound,
} from "./use-connected-agents";
import { useRememberedSignIn } from "./use-remembered-sign-in";
import { isNotFound, retryUnlessRefused } from "@/lib/screens/refusals";
import { useApiScope } from "@/providers/api-scope-provider";

/** The cursor of the first page. A function, so its type stays the
 *  cursor's (a text or none) and is not narrowed to "none". */
const firstPage = (): string | null => null;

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

/** A key `onecli login` made that still works. */
const isLiveCliLoginKey = (key: Key): boolean =>
  key.createdVia === "cli_login" &&
  (key.expiresAt === null || Date.parse(key.expiresAt) > Date.now());

/** First-run check: the agent signed in with `onecli login`. */
export const useCliLoginArrival = (enabled: boolean) => {
  const queryKeys = useQueryKeys();
  return usePollUntilFound(
    queryKeys.v2.apiKeys.cliLogin(),
    () => findInPages(list, isLiveCliLoginKey, ARRIVAL_SCAN_PAGES),
    enabled,
  );
};

/**
 * The person's own signed-in agent in this organization: the live key
 * `onecli login` made, or null while there is none. `wait` is for a page
 * that shows the sign-in card: it asks again every 2 s until the agent
 * signs in, while the page is in view, so the card turns into the agent's
 * line with no reload. Every other reader gets the cached answer, asked
 * again on focus and after any key changes. The answer is remembered per
 * organization, so the next visit's placeholder takes its shape.
 */
export const useYourAgent = ({ wait = false }: { wait?: boolean } = {}) => {
  const queryKeys = useQueryKeys();
  const [, remember] = useRememberedSignIn(useApiScope().organizationId);
  const query = useQuery({
    queryKey: queryKeys.v2.apiKeys.yourAgent(),
    queryFn: () => findInPages(list, isLiveCliLoginKey, ARRIVAL_SCAN_PAGES),
    refetchInterval: (q) => (wait && !q.state.data ? ARRIVAL_POLL_MS : false),
    retry: retryUnlessRefused,
  });
  const known = query.isSuccess;
  const signedIn = query.data != null;
  useEffect(() => {
    if (known) remember(signedIn);
  }, [known, signedIn, remember]);
  return { key: query.data ?? null, isPending: query.isPending };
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

/**
 * Turns a key off for good (`DELETE /v2/keys/{id}`). The API refuses the
 * key from its next call on. The gateway is not told: it never reads these
 * keys, so it holds nothing of them to drop. Agents name the person's live
 * keys (`createdBy.yourKey`), so they are marked stale too, and asked
 * again where they show next. A 404 means the key was revoked elsewhere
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
        queryKey: queryKeys.v2.agents.root(),
        refetchType: "none",
      }),
    ]);
  return useMutation({
    // Only the id: the library also hands a mutation its own context.
    mutationFn: (id: string) => revoke(id),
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
