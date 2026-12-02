"use client";

import { useQuery } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { oldLinkReads } from "@/lib/api/old-links";
import {
  agentConnectQuery,
  type AgentConnectRequest,
} from "@/lib/agent-connect-link";
import { resolveOldWorkspaceLink } from "@/lib/dashboard/old-workspace-redirect";

/**
 * Where an old `/w/<id>/...` link goes, asked of `/v2` once. No retry: a
 * failed lookup reads as not found, and the person can reload. The answer
 * does not change while the page is open, so it is never refetched.
 */
export const useOldWorkspaceLink = (
  pathname: string,
  connect: AgentConnectRequest | null = null,
) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.oldLink(
      pathname,
      connect === null ? null : agentConnectQuery(connect),
    ),
    queryFn: () => resolveOldWorkspaceLink(pathname, oldLinkReads, connect),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
};
