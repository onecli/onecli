"use client";

import { useQuery, type QueryKey } from "@tanstack/react-query";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/** How often a first-run check asks whether its thing is there yet. */
export const ARRIVAL_POLL_MS = 2_000;
/** When a page left alone stops asking. */
export const ARRIVAL_GIVE_UP_MS = 10 * 60 * 1_000;
/** How many of a list's newest pages a first-run check reads each time. */
export const ARRIVAL_SCAN_PAGES = 4;

/**
 * A first-run check that waits for something to exist: `find` runs every
 * 2 s while `enabled`, and stops for good once it answers a row. It reads
 * what is true now, so a reload keeps its progress. Nothing is kept once
 * the page goes.
 */
export const usePollUntilFound = <T>(
  queryKey: QueryKey,
  find: () => Promise<T | null>,
  enabled: boolean,
) =>
  useQuery({
    queryKey,
    queryFn: find,
    enabled: (query) => enabled && !query.state.data,
    refetchInterval: (query) => (query.state.data ? false : ARRIVAL_POLL_MS),
    refetchIntervalInBackground: true,
    gcTime: 0,
    staleTime: 0,
    retry: retryUnlessRefused,
  });
