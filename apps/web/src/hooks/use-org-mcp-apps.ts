"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { apps, setApp, type OrgMcpApp } from "@/lib/api/v2-mcp";
import { retryUnlessRefused } from "@/lib/screens/refusals";
import { appSwitchedWords } from "@/lib/screens/org-mcp-apps/mcp-app-words";

export interface UseOrgMcpAppsOptions {
  /** The organization to read, where the URL names none (the page that
   *  approves a connection). Left out: the page's own. */
  organizationId?: string;
  /** false: do not ask yet (no organization is picked). */
  enabled?: boolean;
}

/**
 * The chat apps that may connect to an organization's vaults over MCP
 * (`GET /v2/org/mcp-apps`), each with its switch. One page: the list is
 * short and fixed.
 */
export const useOrgMcpApps = ({
  organizationId,
  enabled = true,
}: UseOrgMcpAppsOptions = {}) => {
  const queryKeys = useQueryKeys(organizationId);
  return useQuery({
    queryKey: queryKeys.v2.orgMcpApps.list(),
    queryFn: async () => (await apps(organizationId)).data,
    retry: retryUnlessRefused,
    enabled,
  });
};

export interface SetOrgMcpAppInput {
  app: Pick<OrgMcpApp, "id" | "name">;
  allowed: boolean;
}

/**
 * Turns one chat app on or off for the organization
 * (`PATCH /v2/org/mcp-apps/{key}`). Turning it off ends the agent
 * sessions it started, so their lists are read again, and the toast says
 * how many ended. A refusal is shown by whoever asked, so nothing is
 * toasted on error.
 */
export const useSetOrgMcpApp = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ app, allowed }: SetOrgMcpAppInput) =>
      setApp(app.id, allowed),
    onSuccess: async (change) => {
      toast.success(appSwitchedWords(change));
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.orgMcpApps.root(),
        }),
        ...(change.allowed
          ? []
          : [
              queryClient.invalidateQueries({
                queryKey: queryKeys.v2.agentSessions.root(),
              }),
            ]),
      ]);
    },
  });
};
