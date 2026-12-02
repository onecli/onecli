"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import {
  list,
  read,
  remove,
  save,
  type OrgApp,
  type OrgAppFields,
} from "@/lib/api/v2-org-apps";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/**
 * The apps that take an OAuth app of the organization's own
 * (`GET /v2/org/apps`). One page: the list is short and fixed. A screen
 * that needs it only once something is opened asks with `enabled`.
 */
export const useOrgApps = ({ enabled = true }: { enabled?: boolean } = {}) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.orgApps.list(),
    queryFn: async () => (await list()).data,
    retry: retryUnlessRefused,
    enabled,
  });
};

/**
 * What the organization saved for one app (`GET /v2/org/apps/{provider}`):
 * its settings that are not secret, whether a secret is stored, and how
 * many connected accounts a change would disconnect.
 */
export const useOrgApp = (provider: string) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.orgApps.detail(provider),
    queryFn: () => read(provider),
    retry: retryUnlessRefused,
  });
};

/**
 * After a save or a removal: both lists that say something about the app
 * are read again. The catalogue is one of them, since whether an app's
 * sign-in can start follows from these settings.
 */
const useRefreshApps = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({
        queryKey: queryKeys.v2.orgApps.root(),
      }),
      queryClient.invalidateQueries({ queryKey: queryKeys.v2.apps.root() }),
    ]);
};

/**
 * Saves the organization's settings for one app
 * (`PUT /v2/org/apps/{provider}`). The fields sent are dropped with the
 * call: what stays in the cache is the answer, which holds no secret. The
 * API tells the gateway itself, so nothing is sent to it from here. A
 * refusal is shown by the form that asked, so nothing is toasted on error.
 */
export const useSaveOrgApp = (provider: string) => {
  const refresh = useRefreshApps();
  return useMutation({
    mutationFn: (fields: OrgAppFields): Promise<OrgApp> =>
      save(provider, fields),
    // The variables hold what was typed, the secret with it.
    gcTime: 0,
    onSuccess: async () => {
      toast.success("OAuth app saved");
      await refresh();
    },
  });
};

/**
 * Removes the organization's settings for one app
 * (`DELETE /v2/org/apps/{provider}`). The API tells the gateway itself.
 */
export const useRemoveOrgApp = (provider: string) => {
  const refresh = useRefreshApps();
  return useMutation({
    // No argument: the library also hands a mutation its own context.
    mutationFn: () => remove(provider),
    onSuccess: async () => {
      toast.success("OAuth app removed");
      await refresh();
    },
  });
};
