"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { get as getMe, update as updateMe } from "@/lib/api/me";
import { useQueryKeys } from "@/hooks/use-query-keys";

/** The caller, their active organizations and the scoped one (`/v2/me`). */
export const useMe = () => {
  const queryKeys = useQueryKeys();
  return useQuery({ queryKey: queryKeys.me(), queryFn: getMe });
};

/** Your own name (`PATCH /v2/me`). The caller shows its own toast. */
export const useUpdateMe = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => updateMe(name),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.me() });
    },
  });
};
