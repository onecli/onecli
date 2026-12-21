"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import {
  deleteLlmKeyOrder,
  getLlmKeyOrder,
  putLlmKeyOrder,
  type LlmKeyOrder,
  type LlmOrderProvider,
} from "@/lib/api/v2-llm-key-order";

/**
 * The order a vault's LLM keys are tried in, one entry per provider. Read
 * only while `enabled`.
 */
export const useLlmKeyOrder = (vaultId: string, enabled = true) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.services.llmKeyOrder(vaultId),
    queryFn: () => getLlmKeyOrder(vaultId),
    enabled,
  });
};

/**
 * Saves one provider's order. The order lives under the vault's service
 * list, so one invalidation asks both again. A 409 (a key was added or
 * removed meanwhile) is left to the caller, which reloads and says so.
 */
export const useSaveLlmKeyOrder = (vaultId: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<
    LlmKeyOrder,
    Error,
    { provider: LlmOrderProvider; serviceIds: string[] }
  >({
    mutationFn: ({ provider, serviceIds }) =>
      putLlmKeyOrder(vaultId, provider, serviceIds),
    onSuccess: async () => {
      toast.success("Key order saved");
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.services.list(vaultId),
      });
    },
  });
};

/** Drops one provider's saved order, back to the default. */
export const useResetLlmKeyOrder = (vaultId: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, { provider: LlmOrderProvider }>({
    mutationFn: ({ provider }) => deleteLlmKeyOrder(vaultId, provider),
    onSuccess: async () => {
      toast.success("Back to the default order");
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.services.list(vaultId),
      });
    },
  });
};
