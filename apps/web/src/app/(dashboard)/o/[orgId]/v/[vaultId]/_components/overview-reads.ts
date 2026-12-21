"use client";

import { useActivity, useUsage } from "@/hooks/use-v2-activity";
import { OVERVIEW_DAYS } from "./overview-requests";

/** The vault's requests over the Overview's span: the chart's answer, and
 *  the one the Requests today number reads. */
export const useOverviewUsage = (vaultId: string) =>
  useUsage(OVERVIEW_DAYS, { vault: vaultId });

/** The vault's newest requests, the Overview's last part. */
export const useOverviewNewest = (vaultId: string) =>
  useActivity({ vault: vaultId }, null);

/**
 * The Overview's reads that need only the vault's id, started beside the
 * vault's own read. The parts read the same keys through the hooks above,
 * so each is asked for once. The waiting list is not here: it polls, and
 * a screen's poll would keep asking for a vault the API refused.
 */
export const useOverviewFirstReads = (vaultId: string): void => {
  useOverviewUsage(vaultId);
  useOverviewNewest(vaultId);
};
