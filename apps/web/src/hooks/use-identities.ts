"use client";

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { keepPreviousWithin } from "@/lib/api/keep-previous";
import type { QueryKeys } from "@/lib/api/keys";
import { firstPage } from "@/lib/api/pagination";
import { rowFromCachedLists } from "@/lib/api/row-from-cached-lists";
import type { V2Page } from "@/lib/api/v2-client";
import {
  change,
  create,
  createAuthKey,
  get,
  listAuthKeys,
  listOfVault,
  listOwnComputers,
  remove,
  revokeAuthKey,
  type AuthKey,
  type Identity,
  type IdentityChange,
  type IdentityKind,
  type NewAuthKey,
  type NewIdentity,
} from "@/lib/api/v2-identities";
import { retryUnlessRefused } from "@/lib/screens/refusals";
import { usePollUntilFound } from "./use-poll-until-found";

/**
 * One page of one of a vault's two lists, newest first. The last page of
 * the same vault stays on screen, marked stale, while the next loads.
 */
const useVaultIdentityList = (
  vaultId: string,
  kind: IdentityKind,
  cursor: string | null,
) => {
  const queryKeys = useQueryKeys();
  return useQuery<V2Page<Identity>>({
    queryKey: queryKeys.v2.identities.list(vaultId, kind, cursor),
    queryFn: () => listOfVault(vaultId, { kind, cursor }),
    // Another vault's page never stands in for this one's.
    placeholderData: keepPreviousWithin(
      queryKeys.v2.identities.vaultLists(vaultId),
    ),
    retry: retryUnlessRefused,
  });
};

/** The identities that belong to a vault
 *  (`GET /v2/vaults/{id}/identities`). */
export const useVaultIdentities = (vaultId: string, cursor: string | null) =>
  useVaultIdentityList(vaultId, "vault", cursor);

/** The computers of the people who can use a vault
 *  (`GET /v2/vaults/{id}/identities?kind=computer`). */
export const useVaultComputers = (vaultId: string, cursor: string | null) =>
  useVaultIdentityList(vaultId, "computer", cursor);

/**
 * One identity (`GET /v2/identities/{id}`). Opened from a list, its row
 * draws the page's header on the click: a row is the whole identity.
 */
export const useIdentity = (id: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useQuery<Identity>({
    queryKey: queryKeys.v2.identities.detail(id),
    queryFn: () => get(id),
    placeholderData: () =>
      rowFromCachedLists<Identity>(
        queryClient,
        queryKeys.v2.identities.lists(),
        id,
      ),
    retry: retryUnlessRefused,
  });
};

/**
 * An identity's auth keys (`GET /v2/identities/{id}/auth-keys`), newest
 * first, a page at a time. "Show more" adds the next page under the rows
 * already shown.
 */
export const useAuthKeys = (identityId: string) => {
  const queryKeys = useQueryKeys();
  return useInfiniteQuery({
    queryKey: queryKeys.v2.identities.authKeys(identityId),
    queryFn: ({ pageParam }) => listAuthKeys(identityId, pageParam),
    initialPageParam: firstPage(),
    getNextPageParam: (last) => last.nextCursor,
    retry: retryUnlessRefused,
  });
};

/** The person's own computers (`GET /v2/computers`), newest first, a page
 *  at a time. */
export const useOwnComputers = () => {
  const queryKeys = useQueryKeys();
  return useInfiniteQuery({
    queryKey: queryKeys.v2.identities.ownComputers(),
    queryFn: ({ pageParam }) => listOwnComputers(pageParam),
    initialPageParam: firstPage(),
    getNextPageParam: (last) => last.nextCursor,
    retry: retryUnlessRefused,
  });
};

/** How many of the person's newest computers the first-run check reads. */
const ARRIVAL_COMPUTERS = 10;

/** A computer that can start an agent session now: on, with a working
 *  auth key. */
const isWorkingComputer = (computer: Identity): boolean =>
  !computer.paused && computer.authKeyCount > 0;

/**
 * First-run check: a terminal signed in with `onecli login`. Both kinds of
 * sign-in make the computer's identity, so the person's newest computers
 * are asked for every 2 s until one of them works. A paused computer, or
 * one whose auth keys were all revoked or ran out, is not a signed-in
 * terminal.
 */
export const useComputerArrival = (enabled: boolean) => {
  const queryKeys = useQueryKeys();
  return usePollUntilFound(
    queryKeys.v2.identities.firstComputer(),
    async () =>
      (await listOwnComputers(null, ARRIVAL_COMPUTERS)).data.find(
        isWorkingComputer,
      ) ?? null,
    enabled,
  );
};

/**
 * What an identity write makes stale: every identity read, the agent
 * sessions (a pause, a delete or a revoke with its sessions changes their
 * states), the vaults (whose rows count their live sessions) and the
 * person's API keys (a row counts the auth keys it made). The API tells
 * the gateway itself, after the write's audit row.
 */
const afterIdentityWrite = (queryClient: QueryClient, queryKeys: QueryKeys) =>
  Promise.all([
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.identities.root(),
    }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.agentSessions.root(),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.vaults.root() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.apiKeys.root() }),
  ]);

/**
 * What deleting an identity makes stale: the same reads, but not all are
 * asked again at once. The deleted identity's page stays on screen until
 * the list has opened, and its own reads (the identity, its auth keys, the
 * agent sessions it started) would each answer 404. So of the identities
 * only the lists are asked again now. The rest, and the sessions, are
 * asked again where they show next.
 */
const afterIdentityDelete = (queryClient: QueryClient, queryKeys: QueryKeys) =>
  Promise.all([
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.identities.root(),
      refetchType: "none",
    }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.identities.lists(),
    }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.agentSessions.root(),
      refetchType: "none",
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.vaults.root() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.apiKeys.root() }),
  ]);

export interface CreateIdentityInput {
  vaultId: string;
  identity: NewIdentity;
  /** The same for every try of one create, so it is made once. */
  idempotencyKey: string;
}

/**
 * Makes a vault's identity (`POST /v2/vaults/{id}/identities`), with no
 * auth key yet. The refresh is not waited on: the dialog sends the auth
 * key's call next, and that call needs none of those reads. The writes
 * below show their refusals in the dialog or row that made them, so none
 * toasts an error.
 */
export const useCreateIdentity = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Identity, Error, CreateIdentityInput>({
    mutationFn: ({ vaultId, identity, idempotencyKey }) =>
      create(vaultId, identity, idempotencyKey),
    onSuccess: () => {
      void afterIdentityWrite(queryClient, queryKeys);
    },
  });
};

/** The identity a write is about. A computer's words differ. */
export type IdentityRef = Pick<Identity, "id" | "kind">;

export interface ChangeIdentityInput {
  identity: IdentityRef;
  change: IdentityChange;
}

const changedWords = (
  { kind }: IdentityRef,
  { paused }: IdentityChange,
): string => {
  const what = kind === "computer" ? "Computer" : "Identity";
  if (paused === undefined) return `${what} saved`;
  return paused ? `${what} paused` : `${what} turned on`;
};

/** Renames, describes, pauses or turns on an identity
 *  (`PATCH /v2/identities/{id}`). */
export const useChangeIdentity = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Identity, Error, ChangeIdentityInput>({
    mutationFn: ({ identity, change: body }) => change(identity.id, body),
    onSuccess: (changed, { identity, change: body }) => {
      toast.success(changedWords(identity, body));
      queryClient.setQueryData(
        queryKeys.v2.identities.detail(changed.id),
        changed,
      );
    },
    // Also after a refusal: a 404 means it was deleted elsewhere since it
    // was read, so the same reads are stale.
    onSettled: () => afterIdentityWrite(queryClient, queryKeys),
  });
};

/**
 * Deletes a vault's identity, or removes a computer
 * (`DELETE /v2/identities/{id}`): its auth keys stop and the agent
 * sessions it started end. The refresh is not waited on: the page of a
 * deleted identity leaves on the answer. A refused delete asks every read
 * again: a 404 means it was deleted elsewhere since it was read, and its
 * page then says so.
 */
export const useDeleteIdentity = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, IdentityRef>({
    mutationFn: ({ id }) => remove(id),
    onSuccess: (_, { kind }) => {
      toast.success(
        kind === "computer" ? "Computer removed" : "Identity deleted",
      );
      void afterIdentityDelete(queryClient, queryKeys);
    },
    onError: () => {
      void afterIdentityWrite(queryClient, queryKeys);
    },
  });
};

export interface CreateAuthKeyInput {
  identityId: string;
  authKey: NewAuthKey;
  /**
   * Given the auth key's own text, once. It goes to the caller's own state
   * and nowhere else: what this mutation returns, and so what the cache
   * holds, is the key's row without it.
   */
  reveal: (token: string) => void;
}

/**
 * Makes an auth key (`POST /v2/identities/{id}/auth-keys`). The refresh
 * is not waited on: the key is on screen as soon as the call answers, and
 * Done must answer then too.
 */
export const useCreateAuthKey = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<AuthKey, Error, CreateAuthKeyInput>({
    mutationFn: async ({ identityId, authKey, reveal }) => {
      const { key: token, ...made } = await createAuthKey(identityId, authKey);
      reveal(token);
      return made;
    },
    // Nothing of a finished call is kept once its dialog is gone.
    gcTime: 0,
    onSuccess: () => {
      void afterIdentityWrite(queryClient, queryKeys);
    },
  });
};

export interface RevokeAuthKeyInput {
  identityId: string;
  keyId: string;
  /** Also end the agent sessions this key started. */
  endSessions: boolean;
}

/**
 * Turns an auth key off for good
 * (`DELETE /v2/identities/{id}/auth-keys/{keyId}`). A 404 means it was
 * revoked elsewhere since it was read: the same reads are stale, so they
 * are asked again too.
 */
export const useRevokeAuthKey = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, RevokeAuthKeyInput>({
    mutationFn: ({ identityId, keyId, endSessions }) =>
      revokeAuthKey(identityId, keyId, { endSessions }),
    onSuccess: () => {
      toast.success("Auth key revoked");
    },
    onSettled: () => afterIdentityWrite(queryClient, queryKeys),
  });
};
