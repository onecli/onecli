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
import type { KeyValueInput } from "@/lib/api/v2-sources";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { keepPreviousWithin } from "@/lib/api/keep-previous";
import type { QueryKeys } from "@/lib/api/keys";
import { rowFromCachedLists } from "@/lib/api/row-from-cached-lists";
import { SESSION_SERVICES_MAX } from "@/lib/api/v2-agent-sessions";
import {
  create,
  destroy,
  get,
  list,
  listDeleted,
  permissions,
  putPermissions,
  refreshPermissions,
  remove,
  renameService,
  replaceValue,
  restore,
  setEnabled,
  setPlainHttp,
  type Service,
  type ServiceDetails,
  type ServiceListFilter,
  type ServicePermissions,
  type NewKey,
  type PermissionsWrite,
} from "@/lib/api/v2-services";
import type { V2Page } from "@/lib/api/v2-client";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/**
 * One page of a vault's services (`GET /v2/vaults/{id}/services`). The last page
 * of the SAME vault stays on screen while the next one loads (it is marked
 * `isPlaceholderData`). Another vault's rows never do. `filter`: one kind,
 * or the keys that read from one secret manager.
 */
export const useVaultServices = (
  vaultId: string,
  cursor: string | null,
  filter: ServiceListFilter = {},
  { enabled = true }: { enabled?: boolean } = {},
) => {
  const queryKeys = useQueryKeys();
  const listKey = queryKeys.v2.services.list(vaultId);
  return useQuery<V2Page<Service>>({
    queryKey: queryKeys.v2.services.page(vaultId, cursor, filter),
    queryFn: () => list(vaultId, { ...filter, cursor }),
    placeholderData: keepPreviousWithin(listKey),
    retry: retryUnlessRefused,
    enabled,
  });
};

/**
 * Every service of a vault in one list, read page after page: for a
 * picker, which must show all of what can be ticked. `truncated`: the
 * vault holds more than the most a start takes, and the rest is not here.
 * `organizationId`: the vault's organization, where the URL names none
 * (the page that approves a chat app's connection).
 */
export const useEveryVaultService = (
  vaultId: string,
  enabled = true,
  organizationId?: string,
) => {
  const queryKeys = useQueryKeys(organizationId);
  return useQuery<{ services: Service[]; truncated: boolean }>({
    queryKey: queryKeys.v2.services.every(vaultId),
    queryFn: async () => {
      const services: Service[] = [];
      let cursor: string | null = null;
      do {
        const page: V2Page<Service> = await list(
          vaultId,
          { cursor },
          organizationId,
        );
        services.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor !== null && services.length < SESSION_SERVICES_MAX);
      return {
        services: services.slice(0, SESSION_SERVICES_MAX),
        truncated: cursor !== null || services.length > SESSION_SERVICES_MAX,
      };
    },
    retry: retryUnlessRefused,
    enabled,
  });
};

/**
 * Every app of a vault, every page, with no limit: a vault holds few, and
 * a missing one must mean it is not there (an agent's connect link reads
 * it to send a person to the account it already has, and the reconnect
 * notice to name each app that needs a sign-in).
 */
export const useEveryVaultApp = (vaultId: string, enabled = true) => {
  const queryKeys = useQueryKeys();
  return useQuery<Service[]>({
    queryKey: queryKeys.v2.services.everyApp(vaultId),
    queryFn: async () => {
      const services: Service[] = [];
      let cursor: string | null = null;
      do {
        const page: V2Page<Service> = await list(vaultId, {
          cursor,
          kind: "app",
        });
        services.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor !== null);
      return services;
    },
    retry: retryUnlessRefused,
    enabled,
  });
};

/** One service. Opened from a vault's Services list, its row draws the page on
 *  the click (how a key is sent and who added it fill in with the read). */
export const useService = (id: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useQuery<ServiceDetails>({
    queryKey: queryKeys.v2.services.detail(id),
    queryFn: () => get(id),
    placeholderData: () =>
      rowFromCachedLists<Service>(
        queryClient,
        queryKeys.v2.services.lists(),
        id,
      ),
    retry: retryUnlessRefused,
  });
};

/**
 * The read of the service an app connect just made, by the connection id the
 * connect window sent (an app service's id is its connection's id). When it
 * arrives, the vault lists and counts are asked for again, as after any
 * add.
 */
export const connectedServiceQuery = (
  queryKeys: QueryKeys,
  id: string,
): UseQueryOptions<ServiceDetails> => ({
  queryKey: queryKeys.v2.services.detail(id),
  queryFn: async ({ client }) => {
    const service = await get(id);
    await Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.v2.services.lists() }),
      client.invalidateQueries({ queryKey: queryKeys.v2.vaults.root() }),
    ]);
    return service;
  },
  retry: retryUnlessRefused,
});

/** What agents may do with one service (`GET /v2/services/{id}/permissions`). */
export const useServicePermissions = (id: string) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.permissions.detail(id),
    queryFn: () => permissions(id),
    retry: retryUnlessRefused,
  });
};

/**
 * What a service write or an app's sign-in makes stale: every service list
 * and service, every permission and the vaults, whose rows count their
 * services.
 */
const afterServiceWrite = (queryClient: QueryClient, queryKeys: QueryKeys) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.services.root() }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.permissions.root(),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.vaults.root() }),
  ]);

/**
 * A service that left a vault (deleted, or a shared one taken away) left
 * every session that could use it. So what the sessions list, count and
 * offer is asked again.
 */
export const sessionReadsStale = (
  queryClient: QueryClient,
  queryKeys: QueryKeys,
) =>
  queryClient.invalidateQueries({
    queryKey: queryKeys.v2.agentSessions.root(),
  });

/**
 * A key added, deleted, brought back or given a new value may start or stop
 * reading from a source, and each vault's sources list counts the keys that
 * use it (`usedBy`). So every vault's sources list is asked again (only the
 * one on screen refetches), and never a source's entries or live state.
 */
const sourceListsStale = (queryClient: QueryClient, queryKeys: QueryKeys) => {
  const list = queryKeys.v2.sources.list("");
  return queryClient.invalidateQueries({
    queryKey: queryKeys.v2.sources.root(),
    predicate: ({ queryKey }) =>
      queryKey.length === list.length && queryKey.at(-1) === list.at(-1),
  });
};

/**
 * Gives a service a new name. A service write shows its own refusal where
 * it was made (the person is looking there), so none of them toasts an
 * error, and the server drops the changed vault from the gateway itself:
 * the screen calls `/v2` only. Here the refusal (a name another service in
 * the vault has) shows in the dialog. The answer is what is stored now, so
 * the page shows it without asking again, keeping the extras the read gave
 * (`sentAs`, `addedBy`); the lists are asked again. The vaults are left
 * alone: a rename changes no count.
 */
export const useRenameService = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Service, Error, { id: string; name: string }>({
    mutationFn: ({ id, name }) => renameService(id, name),
    onSuccess: async (renamed) => {
      toast.success("Service renamed");
      queryClient.setQueryData<ServiceDetails>(
        queryKeys.v2.services.detail(renamed.id),
        (previous) => (previous ? { ...previous, ...renamed } : renamed),
      );
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.services.lists(),
      });
    },
  });
};

export interface CreateServiceInput {
  vaultId: string;
  /** For the message only. */
  vaultName: string;
  key: NewKey;
  idempotencyKey: string;
}

/**
 * What every way into a vault does once the service is there (a key, an
 * account sign-in, an app connect): one toast, the service in the cache, and
 * the lists and the vaults' counts asked for again, so they show it
 * without a reload. `quiet`: no toast, for a page that says it itself.
 */
export const useServiceAdded = ({ quiet = false } = {}) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useCallback(
    async (service: Service, vaultName: string) => {
      if (!quiet) toast.success(`Added to ${vaultName}`);
      queryClient.setQueryData(
        queryKeys.v2.services.detail(service.id),
        service,
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.services.lists(),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.vaults.root(),
        }),
      ]);
    },
    [queryClient, queryKeys, quiet],
  );
};

/**
 * Adds a key to a vault. Its input holds the key's value, so the finished
 * call is dropped from memory at once (`gcTime: 0`) and nothing of the
 * input is put in the query cache: only the API's answer is, and that has
 * no field for a value. `quiet`: no toast, for a page that says it itself.
 */
export const useCreateService = ({ quiet = false } = {}) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  const added = useServiceAdded({ quiet });
  return useMutation<Service, Error, CreateServiceInput>({
    mutationFn: ({ vaultId, key, idempotencyKey }) =>
      create(vaultId, key, idempotencyKey),
    gcTime: 0,
    onSuccess: (made, { vaultName }) =>
      Promise.all([
        added(made, vaultName),
        sourceListsStale(queryClient, queryKeys),
      ]),
  });
};

/**
 * After a delete only the lists, the vaults' counts and the session reads
 * are asked for again. The service itself is not: the page that shows it is about to be
 * left, and asking would only fetch a 404.
 */
export const useDeleteService = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: remove,
    onSuccess: async () => {
      toast.success("Service deleted");
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.services.lists(),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.vaults.root(),
        }),
        sessionReadsStale(queryClient, queryKeys),
        sourceListsStale(queryClient, queryKeys),
      ]);
    },
  });
};

/**
 * A vault's deleted services (Recently deleted), the last deleted first, a
 * page at a time: each "Show more" adds the next page under the last.
 * Read only while the dialog is open. Restore and Delete forever refresh
 * every page loaded (the key is under `services.lists()`).
 */
export const useDeletedServices = (
  vaultId: string,
  { enabled = true }: { enabled?: boolean } = {},
) => {
  const queryKeys = useQueryKeys();
  return useInfiniteQuery<
    V2Page<Service>,
    Error,
    InfiniteData<V2Page<Service>, string | null>,
    ReturnType<typeof queryKeys.v2.services.deleted>,
    string | null
  >({
    queryKey: queryKeys.v2.services.deleted(vaultId),
    queryFn: ({ pageParam }) => listDeleted(vaultId, pageParam),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    retry: retryUnlessRefused,
    enabled,
  });
};

/**
 * Brings a deleted service back. It returns to the vault's list and counts,
 * with the permissions it had, so all of those are asked for again. A
 * refusal (a name clash, the vault) shows where it was pressed: no toast.
 */
export const useRestoreService = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Service, Error, string>({
    mutationFn: restore,
    onSuccess: async (restored) => {
      toast.success(`${restored.name} restored`);
      queryClient.setQueryData(
        queryKeys.v2.services.detail(restored.id),
        restored,
      );
      await Promise.all([
        afterServiceWrite(queryClient, queryKeys),
        sourceListsStale(queryClient, queryKeys),
      ]);
    },
  });
};

/**
 * Destroys a deleted service for good. Only Recently deleted shows it, so
 * only the lists are asked for again: the vault's counts never held it.
 */
export const useDestroyService = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: destroy,
    onSuccess: async () => {
      toast.success("Service deleted forever");
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.services.lists(),
      });
    },
  });
};

/**
 * What an app's sign-in can change, read again: the services (a row drops
 * its "Sign in again", and can use more tools), their permissions, and the
 * vaults, which say whether an app still needs a sign-in. A connect window
 * that stays open after a partial sign-in can answer more than once, and
 * each answer needs this.
 */
export const useSignedInAgain = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useCallback(
    () => void afterServiceWrite(queryClient, queryKeys),
    [queryClient, queryKeys],
  );
};

/**
 * Reads again from the app what a service's key may do, after its
 * permissions were changed there. The answer is what is kept now, so the
 * tab shows it without asking again. A refusal is the caller's to say: it
 * knows the app's name.
 */
export const useRefreshServicePermissions = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<ServicePermissions, Error, string>({
    mutationFn: refreshPermissions,
    onSuccess: async (read, id) => {
      queryClient.setQueryData(queryKeys.v2.permissions.detail(id), read);
      // The service's row and page carry a summary of these.
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.services.root(),
      });
    },
  });
};

export const useSaveServicePermissions = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<
    ServicePermissions,
    Error,
    { id: string; write: PermissionsWrite }
  >({
    mutationFn: ({ id, write }) => putPermissions(id, write),
    onSuccess: async (saved, { id }) => {
      toast.success("Permissions saved");
      // The answer is what is stored now: show it without asking again.
      queryClient.setQueryData(queryKeys.v2.permissions.detail(id), saved);
      // The service's row and page carry a summary of these.
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.services.root(),
      });
    },
  });
};

/**
 * Turns plain http on or off for one service. The refusal shows on the
 * switch, where it was flipped: no toast for it. The answer is what is
 * stored now, so the service shows it without asking again; its lists are
 * asked again. The API flushes the vault from the gateway itself, and the
 * flush here makes sure the next request sees the change.
 */
export const useSetServicePlainHttp = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Service, Error, { id: string; allowPlainHttp: boolean }>({
    mutationFn: ({ id, allowPlainHttp }) => setPlainHttp(id, allowPlainHttp),
    onSuccess: async (saved) => {
      toast.success(
        saved.allowPlainHttp
          ? "Plain HTTP allowed for this service"
          : "Plain HTTP turned off for this service",
      );
      queryClient.setQueryData(queryKeys.v2.services.detail(saved.id), saved);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.services.root(),
      });
    },
  });
};

/**
 * Turns a service back on for agent sessions. The refusal shows where the
 * button was pressed: no toast for it. The API flushes the vault from the
 * gateway itself.
 */
export const useTurnOnService = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Service, Error, { id: string }>({
    mutationFn: ({ id }) => setEnabled(id, true),
    onSuccess: async (saved) => {
      queryClient.setQueryData(queryKeys.v2.services.detail(saved.id), saved);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.services.root(),
      });
    },
  });
};

export interface ReplaceServiceValueInput {
  id: string;
  value: KeyValueInput;
  /** The version the person read, sent as If-Match. */
  version: number;
}

/**
 * Sets a key's value. Its input holds the value, so the finished call is
 * dropped from memory at once (`gcTime: 0`) and only the API's answer,
 * which has no field for a value, goes in the cache. The refusal shows in
 * the dialog: no toast for it. The API flushes the vault from the gateway
 * itself.
 */
export const useReplaceServiceValue = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<ServiceDetails, Error, ReplaceServiceValueInput>({
    mutationFn: ({ id, value, version }) => replaceValue(id, value, version),
    gcTime: 0,
    onSuccess: async (saved) => {
      toast.success("Value replaced");
      queryClient.setQueryData(queryKeys.v2.services.detail(saved.id), saved);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.services.root(),
        }),
        sourceListsStale(queryClient, queryKeys),
      ]);
    },
  });
};
