"use client";

import { useQuery } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { keepPreviousWithin } from "@/lib/api/keep-previous";
import type { QueryKeys } from "@/lib/api/keys";
import { list, type ActivityFilters } from "@/lib/api/v2-activity";
import {
  sessionNames,
  summary,
  vaultNames,
  type UsageDays,
  type UsageFilters,
} from "@/lib/api/v2-usage";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/** The log and its counts change on every request an agent makes, so no
 *  write invalidates them: they are read again once 30 s old. */
export const ACTIVITY_STALE_MS = 30_000;

/** Filters with their empty values dropped, so "no vault" is one key. */
const activityFilters = ({
  vault,
  session,
  result,
  from,
  to,
}: ActivityFilters): ActivityFilters => ({
  ...(vault && { vault }),
  ...(session && { session }),
  ...(result && { result }),
  ...(from && { from }),
  ...(to && { to }),
});

const usageFilters = ({ vault, session }: UsageFilters): UsageFilters => ({
  ...(vault && { vault }),
  ...(session && { session }),
});

/** Whether a cached log page is about the same vault, or both about none.
 *  One vault's rows never stand in for another's while it loads. */
const isVaultLog = (
  queryKeys: QueryKeys,
  key: readonly unknown[] | undefined,
  vault: string | null,
): boolean => {
  const prefix = queryKeys.v2.activity.vaultLists(vault);
  return (
    key !== undefined &&
    prefix.every((part, index) => Object.is(key[index], part))
  );
};

/**
 * One page of the request log (`GET /v2/activity`), newest first. The
 * cursor is the page's place. The last page of the same vault stays on
 * screen while the next one loads.
 */
export const useActivity = (
  filters: ActivityFilters,
  cursor: string | null,
) => {
  const queryKeys = useQueryKeys();
  const tidied = activityFilters(filters);
  const vault = tidied.vault ?? null;
  return useQuery({
    queryKey: queryKeys.v2.activity.list(tidied, cursor),
    queryFn: () => list(tidied, cursor),
    staleTime: ACTIVITY_STALE_MS,
    placeholderData: (previous, previousQuery) =>
      isVaultLog(queryKeys, previousQuery?.queryKey, vault)
        ? previous
        : undefined,
    retry: retryUnlessRefused,
  });
};

/** The request counts (`GET /v2/usage`) over 4, 14 or 30 days. */
export const useUsage = (days: UsageDays, filters: UsageFilters = {}) => {
  const queryKeys = useQueryKeys();
  const tidied = usageFilters(filters);
  return useQuery({
    queryKey: queryKeys.v2.usage.summary(days, tidied),
    queryFn: () => summary(days, tidied),
    staleTime: ACTIVITY_STALE_MS,
    placeholderData: keepPreviousWithin(queryKeys.v2.root()),
    retry: retryUnlessRefused,
  });
};

/** The first vaults' names, for the filters and the By vault labels. */
export const useVaultNames = (enabled = true) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.usage.vaultNames(),
    queryFn: vaultNames,
    staleTime: ACTIVITY_STALE_MS,
    retry: retryUnlessRefused,
    enabled,
  });
};

/**
 * The first sessions' names, for the filters and the Busiest sessions labels.
 * A page about one vault names it, and gets that vault's sessions only.
 */
export const useSessionNames = (vault?: string) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.usage.sessionNames(vault ?? null),
    queryFn: () => sessionNames(vault),
    staleTime: ACTIVITY_STALE_MS,
    retry: retryUnlessRefused,
  });
};
