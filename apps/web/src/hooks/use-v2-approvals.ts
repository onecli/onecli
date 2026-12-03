"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import {
  decide,
  list,
  type V2Approval,
  type V2ApprovalDecision,
} from "@/lib/api/v2-approvals";
import { requestIdOf, retryUnlessRefused } from "@/lib/screens/refusals";

/** How often the waiting box looks again. The bell long-polls on its own. */
export const WAITING_REFETCH_MS = 5_000;

/** The requests waiting on the person, on one vault or on all of theirs. */
export const useV2Approvals = (vault: string | null) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.approvals.list(vault),
    queryFn: () => list(vault),
    refetchInterval: WAITING_REFETCH_MS,
    refetchIntervalInBackground: false,
    retry: retryUnlessRefused,
  });
};

/**
 * The top bar's bell: how many requests wait on the person across the
 * organization's vaults. The same read (and cache entry) as the waiting
 * box's "all vaults" list, so a decision there moves the badge at once.
 * Polite: every 30 seconds, and not while the tab is hidden.
 */
export const BELL_REFETCH_MS = 30_000;

export const useV2ApprovalsCount = (enabled: boolean) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.approvals.list(null),
    queryFn: () => list(null),
    select: (page) => page.data.length,
    refetchInterval: BELL_REFETCH_MS,
    refetchIntervalInBackground: false,
    retry: retryUnlessRefused,
    enabled,
  });
};

/**
 * Approve or deny one waiting request. Both the box's list and the bell's
 * are read again afterwards, so the two never disagree about what waits.
 */
export const useDecideV2Approval = () => {
  const queryKeys = useQueryKeys();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      approval,
      decision,
    }: {
      approval: Pick<V2Approval, "id" | "vaultId">;
      decision: V2ApprovalDecision;
    }) => decide(approval, decision),
    onSuccess: (_answer, { decision }) => {
      toast.success(decision === "approve" ? "Approved." : "Denied.");
    },
    onError: (error) => {
      const id = requestIdOf(error);
      toast.error(
        "Could not answer the request. It may have been answered already.",
        id ? { description: `Request id ${id}` } : undefined,
      );
    },
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.v2.approvals.root() }),
        qc.invalidateQueries({ queryKey: queryKeys.approvals.all() }),
        qc.invalidateQueries({ queryKey: queryKeys.v2.activity.root() }),
      ]),
  });
};
