"use client";

import { useQuery } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { list, type App } from "@/lib/api/v2-apps";
import { retryUnlessRefused } from "@/lib/screens/refusals";

export interface UseAppsOptions {
  /** false: do not ask yet (a dialog that is closed). */
  enabled?: boolean;
  /** A vault: each app's `available` is for it. */
  vaultId?: string;
}

/**
 * The apps that can be connected (`GET /v2/apps`), by name. The key holds
 * the organization, so one organization's "needs setup" is never shown to
 * another.
 */
export const useApps = ({ enabled = true, vaultId }: UseAppsOptions = {}) => {
  const queryKeys = useQueryKeys();
  return useQuery<App[]>({
    queryKey: queryKeys.v2.apps.list(vaultId ?? null),
    queryFn: async () => (await list(vaultId)).data,
    retry: retryUnlessRefused,
    enabled,
  });
};

/** One app of the list by its id, or null: not loaded, or not listed. */
export const appById = (
  apps: readonly App[] | undefined,
  id: string | null | undefined,
): App | null => apps?.find((app) => app.id === id) ?? null;
