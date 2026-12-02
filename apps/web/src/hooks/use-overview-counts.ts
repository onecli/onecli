"use client";

import { useQuery } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { read } from "@/lib/api/v2-counts";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/** How long the Overview's totals stay fresh: no write invalidates them
 *  all, so they are read again once a minute old. */
export const OVERVIEW_COUNTS_STALE_MS = 60_000;

/** The Overview's totals of vaults, items and agents (`GET /v2/counts`). */
export const useOverviewCounts = () => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.counts(),
    queryFn: read,
    staleTime: OVERVIEW_COUNTS_STALE_MS,
    retry: retryUnlessRefused,
  });
};
