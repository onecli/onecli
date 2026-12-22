"use client";

import { useQuery } from "@tanstack/react-query";
import { orgMembers } from "@/lib/api";
import { fetchAllPages } from "@/lib/api/pagination";
import { useQueryKeys } from "@/hooks/use-query-keys";

const PAGE_LIMIT = 100;

/** Org members (all pages), the identity pickers' candidates. */
export const useOrgMembersList = (enabled: boolean) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.orgMembers.list(),
    queryFn: () =>
      fetchAllPages((cursor) => orgMembers.list({ limit: PAGE_LIMIT, cursor })),
    enabled,
    // The read is admin-only; a non-admin gets a deterministic 403, which is
    // expected, not retryable.
    retry: false,
  });
};
