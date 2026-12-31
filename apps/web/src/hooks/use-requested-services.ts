"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import {
  clear,
  list,
  type RequestedService,
} from "@/lib/api/v2-requested-services";

/**
 * What agents asked for on a vault and it does not have yet
 * (`GET /v2/vaults/{id}/requested-services`). An older server has no such
 * route and refuses the read: the page then shows no list, as for an
 * empty one. The page waits for this answer, so a read that fails is not
 * tried again.
 */
export const useRequestedServices = (vaultId: string) => {
  const queryKeys = useQueryKeys();
  return useQuery<RequestedService[]>({
    queryKey: queryKeys.v2.services.requested(vaultId),
    queryFn: () => list(vaultId),
    retry: false,
  });
};

/** Empties a vault's asked services ("Not now"). The list is empty at
 *  once. A refusal shows where the person pressed, so none is toasted. */
export const useClearRequestedServices = (vaultId: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => clear(vaultId),
    onSuccess: () =>
      queryClient.setQueryData<RequestedService[]>(
        queryKeys.v2.services.requested(vaultId),
        [],
      ),
  });
};
