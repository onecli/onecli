"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import {
  approve,
  authorization,
  deny,
  type McpApproval,
} from "@/lib/api/v2-mcp";
import { leaveForApp } from "@/lib/mcp/leave-for-app";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/**
 * The hooks of the page that approves a chat app's connection
 * (`/authorize/<id>`). Its address names no organization, so an approval
 * names the vault's in the call. Refusals are shown on the page itself,
 * so none of these raises a toast.
 */

/**
 * The request the link names. The API checks the app each time it is
 * read, so it is asked once: never again on focus.
 */
export const useMcpAuthorization = (id: string) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.mcpAuthorization(id),
    queryFn: () => authorization(id),
    retry: retryUnlessRefused,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
};

/** What the person answered: no, or yes with what the app gets and the
 *  organization of the vault. */
export type McpDecision =
  | { decision: "deny" }
  | { decision: "approve"; approval: McpApproval; organizationId: string };

/**
 * Approves or denies the request, then sends the browser to the app's own
 * address, which is how the app hears the answer. A refusal may mean the
 * request is over or the organization turned the app off, so both are
 * read again and the page says which.
 */
export const useDecideMcpAuthorization = (id: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (answer: McpDecision) =>
      answer.decision === "deny"
        ? deny(id)
        : approve(id, answer.approval, answer.organizationId),
    onSuccess: ({ redirectTo }) => leaveForApp(redirectTo),
    onError: (_error, answer) =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.mcpAuthorization(id),
        }),
        ...(answer.decision === "approve"
          ? [
              queryClient.invalidateQueries({
                queryKey: queryKeys.v2.orgMcpApps.root(answer.organizationId),
              }),
            ]
          : []),
      ]),
  });
};
