"use client";

import { useUsage } from "@/hooks/use-v2-activity";
import type { UsageDays } from "@/lib/api/v2-usage";
import { useVault } from "@/hooks/use-vaults";
import { failedToShow } from "@/lib/screens/refusals";

/**
 * One number of a vault's Overview. `value` is undefined until the read
 * answers. Each number has its own hook, so the source of one can change
 * without the page knowing.
 */
export interface VaultNumber {
  value: number | undefined;
  /** It could not be read, and there is no earlier answer to show. */
  isError: boolean;
}

/** How many services the vault holds: its own answer's count. */
export const useVaultServiceCount = (vaultId: string): VaultNumber => {
  const vault = useVault(vaultId);
  return { value: vault.data?.serviceCount, isError: failedToShow(vault) };
};

/** How many agent sessions are live on the vault: its own answer's count. */
export const useLiveSessionCount = (vaultId: string): VaultNumber => {
  const vault = useVault(vaultId);
  return { value: vault.data?.sessionCount, isError: failedToShow(vault) };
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
    isError: failedToShow(usage),
  };
};
