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
import { newIdempotencyKey } from "@/lib/api/idempotency-key";
import { keepPreviousWithin } from "@/lib/api/keep-previous";
import type { QueryKeys } from "@/lib/api/keys";
import { firstPage } from "@/lib/api/pagination";
import { rowFromCachedLists } from "@/lib/api/row-from-cached-lists";
import { V2ApiError, type V2Page } from "@/lib/api/v2-client";
import {
  change,
  create,
  createAuthKey,
  get,
  listAuthKeys,
  listOfVault,
  remove,
  revokeAuthKey,
  type AuthKey,
  type Machine,
  type MachineChange,
  type NewAuthKey,
  type NewMachine,
} from "@/lib/api/v2-machines";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/**
 * One page of a vault's machines (`GET /v2/vaults/{id}/machines`), newest
 * first. The last page of the same vault stays on screen, marked stale,
 * while the next loads.
 */
export const useVaultMachines = (
  vaultId: string,
  cursor: string | null,
  { enabled = true }: { enabled?: boolean } = {},
) => {
  const queryKeys = useQueryKeys();
  return useQuery<V2Page<Machine>>({
    queryKey: queryKeys.v2.machines.list(vaultId, cursor),
    queryFn: () => listOfVault(vaultId, cursor),
    // Another vault's page never stands in for this one's.
    placeholderData: keepPreviousWithin(
      queryKeys.v2.machines.vaultLists(vaultId),
    ),
    retry: retryUnlessRefused,
    enabled,
  });
};

/**
 * One machine (`GET /v2/machines/{id}`). Opened from a list, its row draws
 * the page's header on the click: a row is the whole machine.
 */
export const useMachine = (id: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useQuery<Machine>({
    queryKey: queryKeys.v2.machines.detail(id),
    queryFn: () => get(id),
    placeholderData: () =>
      rowFromCachedLists<Machine>(
        queryClient,
        queryKeys.v2.machines.lists(),
        id,
      ),
    retry: retryUnlessRefused,
  });
};

/**
 * A machine's auth keys (`GET /v2/machines/{id}/auth-keys`), newest first,
 * a page at a time. "Show more" adds the next page under the rows already
 * shown.
 */
export const useAuthKeys = (machineId: string) => {
  const queryKeys = useQueryKeys();
  return useInfiniteQuery({
    queryKey: queryKeys.v2.machines.authKeys(machineId),
    queryFn: ({ pageParam }) => listAuthKeys(machineId, pageParam),
    initialPageParam: firstPage(),
    getNextPageParam: (last) => last.nextCursor,
    retry: retryUnlessRefused,
  });
};

/**
 * What a machine write makes stale: every machine read, the agent sessions
 * (a pause, a delete or a revoke with its sessions changes their states),
 * the vaults (whose rows count their live sessions) and the person's API
 * keys (a row counts the auth keys it made). The API tells the gateway
 * itself, after the write's audit row.
 */
const afterMachineWrite = (queryClient: QueryClient, queryKeys: QueryKeys) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.machines.root() }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.agentSessions.root(),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.vaults.root() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.apiKeys.root() }),
  ]);

/**
 * What deleting a machine makes stale: the same reads, but not all are
 * asked again at once. The deleted machine's page stays on screen until the
 * list has opened, and its own reads (the machine, its auth keys, the agent
 * sessions it started) would each answer 404. So of the machines only the
 * lists are asked again now. The rest, and the sessions, are asked again
 * where they show next.
 */
const afterMachineDelete = (queryClient: QueryClient, queryKeys: QueryKeys) =>
  Promise.all([
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.machines.root(),
      refetchType: "none",
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.machines.lists() }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.agentSessions.root(),
      refetchType: "none",
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.vaults.root() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.apiKeys.root() }),
  ]);

export interface CreateMachineInput {
  vaultId: string;
  machine: NewMachine;
  /** The same for every try of one create, so it is made once. */
  idempotencyKey: string;
}

/**
 * Makes a vault's machine (`POST /v2/vaults/{id}/machines`), with no auth
 * key yet. The refresh is not waited on: the dialog sends the auth key's
 * call next, and that call needs none of those reads. The writes below show
 * their refusals in the dialog or row that made them, so none toasts an
 * error.
 */
export const useCreateMachine = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Machine, Error, CreateMachineInput>({
    mutationFn: ({ vaultId, machine, idempotencyKey }) =>
      create(vaultId, machine, idempotencyKey),
    onSuccess: () => {
      void afterMachineWrite(queryClient, queryKeys);
    },
  });
};

/** The vault's machine with exactly this name, read page by page, or
 *  null. Names are unique in a vault. */
const findMachineNamed = async (
  vaultId: string,
  name: string,
): Promise<Machine | null> => {
  let cursor: string | null = null;
  do {
    const page: V2Page<Machine> = await listOfVault(vaultId, cursor);
    const found = page.data.find((machine) => machine.name === name);
    if (found) return found;
    cursor = page.nextCursor;
  } while (cursor !== null);
  return null;
};

export interface NamedMachineInput {
  vaultId: string;
  name: string;
}

/**
 * The vault's machine with this name, made when there is none
 * (`POST /v2/vaults/{id}/machines`, with no auth key yet). A 409 says the
 * name is taken: an earlier try, or a teammate, made it, so it is read
 * and used. Its refusals show where it was asked.
 */
export const useNamedMachine = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Machine, Error, NamedMachineInput>({
    mutationFn: async ({ vaultId, name }) => {
      try {
        return await create(vaultId, { name }, newIdempotencyKey());
      } catch (error) {
        const taken = error instanceof V2ApiError && error.status === 409;
        const found = taken ? await findMachineNamed(vaultId, name) : null;
        if (found) return found;
        throw error;
      }
    },
    onSuccess: () => {
      void afterMachineWrite(queryClient, queryKeys);
    },
  });
};

export interface ChangeMachineInput {
  machineId: string;
  change: MachineChange;
}

const changedWords = ({ paused }: MachineChange): string => {
  if (paused === undefined) return "Machine saved";
  return paused ? "Machine paused" : "Machine turned on";
};

/** Renames, describes, pauses or turns on a machine
 *  (`PATCH /v2/machines/{id}`). */
export const useChangeMachine = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Machine, Error, ChangeMachineInput>({
    mutationFn: ({ machineId, change: body }) => change(machineId, body),
    onSuccess: (changed, { change: body }) => {
      toast.success(changedWords(body));
      queryClient.setQueryData(
        queryKeys.v2.machines.detail(changed.id),
        changed,
      );
    },
    // Also after a refusal: a 404 means it was deleted elsewhere since it
    // was read, so the same reads are stale.
    onSettled: () => afterMachineWrite(queryClient, queryKeys),
  });
};

/**
 * Deletes a machine (`DELETE /v2/machines/{id}`): its auth keys stop and
 * the agent sessions it started end. The refresh is not waited on: the page
 * of a deleted machine leaves on the answer. A refused delete asks every
 * read again: a 404 means it was deleted elsewhere since it was read, and
 * its page then says so.
 */
export const useDeleteMachine = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (machineId) => remove(machineId),
    onSuccess: () => {
      toast.success("Machine deleted");
      void afterMachineDelete(queryClient, queryKeys);
    },
    onError: () => {
      void afterMachineWrite(queryClient, queryKeys);
    },
  });
};

export interface CreateAuthKeyInput {
  machineId: string;
  authKey: NewAuthKey;
  /**
   * Given the auth key's own text, once. It goes to the caller's own state
   * and nowhere else: what this mutation returns, and so what the cache
   * holds, is the key's row without it.
   */
  reveal: (token: string) => void;
}

/**
 * Makes an auth key (`POST /v2/machines/{id}/auth-keys`). The refresh is
 * not waited on: the key is on screen as soon as the call answers, and Done
 * must answer then too.
 */
export const useCreateAuthKey = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<AuthKey, Error, CreateAuthKeyInput>({
    mutationFn: async ({ machineId, authKey, reveal }) => {
      const { key: token, ...made } = await createAuthKey(machineId, authKey);
      reveal(token);
      return made;
    },
    // Nothing of a finished call is kept once its dialog is gone.
    gcTime: 0,
    onSuccess: () => {
      void afterMachineWrite(queryClient, queryKeys);
    },
  });
};

export interface RevokeAuthKeyInput {
  machineId: string;
  keyId: string;
  /** Also end the agent sessions this key started. */
  endSessions: boolean;
}

/**
 * Turns an auth key off for good
 * (`DELETE /v2/machines/{id}/auth-keys/{keyId}`). A 404 means it was
 * revoked elsewhere since it was read: the same reads are stale, so they
 * are asked again too.
 */
export const useRevokeAuthKey = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, RevokeAuthKeyInput>({
    mutationFn: ({ machineId, keyId, endSessions }) =>
      revokeAuthKey(machineId, keyId, { endSessions }),
    onSuccess: () => {
      toast.success("Auth key revoked");
    },
    onSettled: () => afterMachineWrite(queryClient, queryKeys),
  });
};
