"use client";

import { skipToken, useQuery } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { keepPreviousWithin } from "@/lib/api/keep-previous";
import type { QueryKeys } from "@/lib/api/keys";
import {
  list,
  type ActivityFilters,
  type ActivityRow,
} from "@/lib/api/v2-activity";
import {
  summary,
  vaultNames,
  type UsageDays,
  type UsageFilters,
} from "@/lib/api/v2-usage";
import { retryUnlessRefused } from "@/lib/screens/refusals";
import { firstCallOf } from "@/lib/screens/sessions/new-session/session-watch";
import { ARRIVAL_POLL_MS } from "./use-poll-until-found";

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
  q,
}: ActivityFilters): ActivityFilters => ({
  ...(vault && { vault }),
  ...(session && { session }),
  ...(result && { result }),
  ...(from && { from }),
  ...(to && { to }),
  ...(q && { q }),
});

const usageFilters = ({ vault }: UsageFilters): UsageFilters => ({
  ...(vault && { vault }),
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
  enabled = true,
) => {
  const queryKeys = useQueryKeys();
  const tidied = activityFilters(filters);
  const vault = tidied.vault ?? null;
  return useQuery({
    queryKey: queryKeys.v2.activity.list(tidied, cursor),
    queryFn: () => list(tidied, cursor),
    enabled,
    staleTime: ACTIVITY_STALE_MS,
    placeholderData: (previous, previousQuery) =>
      isVaultLog(queryKeys, previousQuery?.queryKey, vault)
        ? previous
        : undefined,
    retry: retryUnlessRefused,
  });
};

/**
 * A request as it is now, from its row in a list. Only one held for an
 * answer still changes, so only that one is read, while `shown`. The read
 * is its own (the held requests of its session at its instant), because
 * newer requests can push it off its list's page before the answer.
 */
export const useRequestNow = (
  row: ActivityRow | null,
  shown: boolean,
): ActivityRow | null => {
  const held = row?.result === "approval" && row.approval === null;
  const read = useActivity(
    held
      ? {
          vault: row.vaultId,
          session: row.sessionId,
          result: "approval",
          from: row.createdAt,
          to: row.createdAt,
        }
      : {},
    null,
    held && shown,
  );
  if (!held) return row;
  return read.data?.data.find(({ id }) => id === row.id) ?? row;
};

/**
 * A session's first requests, read every 2 s while `enabled` until one
 * had a credential added: whether it has called, and for which service.
 * `sessionId` null: nothing to read yet.
 */
export const useFirstCall = (sessionId: string | null, enabled: boolean) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.activity.firstCall(sessionId),
    queryFn:
      sessionId === null
        ? skipToken
        : async () => firstCallOf((await list({ session: sessionId })).data),
    enabled: (query) => enabled && !query.state.data?.serviceId,
    refetchInterval: (query) =>
      query.state.data?.serviceId ? false : ARRIVAL_POLL_MS,
    refetchIntervalInBackground: true,
    gcTime: 0,
    staleTime: 0,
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
