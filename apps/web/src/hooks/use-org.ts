"use client";

import { useQuery } from "@tanstack/react-query";
import { org } from "@/lib/api";
import { useQueryKeys } from "@/hooks/use-query-keys";

/**
 * Whether the caller is an org admin (`GET /v1/org/membership`), for UI only
 * admins can act on. Every edition: without roles every member is an admin.
 * A missing `data` means "not known yet": hide admin UI until it resolves.
 */
export const useOrgMembership = (enabled = true) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.org.membership(),
    queryFn: org.membership,
    enabled,
    staleTime: 5 * 60_000,
  });
};
