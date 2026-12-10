"use client";

import { useWaitingAccessRequests } from "@/hooks/use-access-requests";
import { useV2Approvals } from "@/hooks/use-v2-approvals";
import { useUsage } from "@/hooks/use-v2-activity";
import type { UsageDays } from "@/lib/api/v2-usage";
import { useVault } from "@/hooks/use-vaults";

/**
 * One number of a vault's Overview. `value` is undefined until the read
 * answers. Each number has its own hook, so the source of one can change
 * without the page knowing.
 */
export interface VaultNumber {
  value: number | undefined;
  isError: boolean;
  /** The count is of a first page and the API has more: shown as "50+". */
  more?: boolean;
}

/** How many services the vault holds: its own answer's count. */
export const useVaultServiceCount = (vaultId: string): VaultNumber => {
  const vault = useVault(vaultId);
  return { value: vault.data?.serviceCount, isError: vault.isError };
};

/** How many agent sessions are live on the vault: its own answer's count. */
export const useLiveSessionCount = (vaultId: string): VaultNumber => {
  const vault = useVault(vaultId);
  return { value: vault.data?.sessionCount, isError: vault.isError };
};

/**
 * How many requests agents made on the vault today, by the UTC day: the
 * usage read counts whole UTC days and takes no other midnight, so the
 * tile's label says UTC. Today is the last day of any span: `days` is the
 * Overview chart's, so the number and the chart share one answer.
 */
export const useRequestsToday = (
  vaultId: string,
  days: UsageDays,
): VaultNumber => {
  const usage = useUsage(days, { vault: vaultId });
  return {
    value: usage.data ? (usage.data.byDay.at(-1)?.count ?? 0) : undefined,
    isError: usage.isError,
  };
};

/**
 * How many things on the vault wait on the person: the calls the gateway
 * holds for their answer, and the access requests of its agent sessions.
 * Known once both reads answer, so the number never grows as it loads.
 * The access requests are a first page: when the API has more, so does
 * the number. One vault's held calls are never cut.
 */
export const useWaitingCount = (vaultId: string): VaultNumber => {
  const held = useV2Approvals(vaultId);
  const asked = useWaitingAccessRequests(vaultId);
  return {
    value:
      held.data && asked.data
        ? held.data.data.length + asked.data.data.length
        : undefined,
    isError: held.isError || asked.isError,
    more: (asked.data?.nextCursor ?? null) !== null,
  };
};
