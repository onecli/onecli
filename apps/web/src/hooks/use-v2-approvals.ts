"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import {
  decide,
  list,
  type V2Approval,
  type V2ApprovalDecision,
  type V2ApprovalList,
} from "@/lib/api/v2-approvals";
import { approvalRefusalWords } from "@/lib/screens/activity/approval-refusal";
import { COMMAND_APPROVED } from "@/lib/screens/activity/command-words";
import { requestIdOf, retryUnlessRefused } from "@/lib/screens/refusals";

/** How often the waiting box looks again. The bell long-polls on its own. */
export const WAITING_REFETCH_MS = 5_000;

/**
 * The requests waiting on the person, on one vault or on all of theirs. One
 * vault's show at once from the bell's read, which holds every vault's: the
 * waiting box is then on the page from the start, and does not push what is
 * under it down when its own read lands.
 */
export const useV2Approvals = (vault: string | null) => {
  const queryKeys = useQueryKeys();
  const qc = useQueryClient();
  return useQuery({
    queryKey: queryKeys.v2.approvals.list(vault),
    queryFn: () => list(vault),
    placeholderData: () => {
      const every =
        vault === null
          ? undefined
          : qc.getQueryData<V2ApprovalList>(queryKeys.v2.approvals.list(null));
      return (
        every && {
          ...every,
          data: every.data.filter((approval) => approval.vaultId === vault),
        }
      );
    },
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

/** What the toast says after an answer went through. */
const DONE: Record<V2ApprovalDecision, string> = {
  approve: "Approved.",
  deny: "Denied.",
  always_allow: "Approved. This tool is now always allowed.",
  // Never the command itself: it may hold private text.
  approve_command: `${COMMAND_APPROVED}.`,
};

/**
 * Approve or deny one waiting request, always allow its tool, or approve
 * the command it came from. Both the
 * box's list and the bell's are read again afterwards, so the two never
 * disagree about what waits. Always allow also changes a service's
 * permission, so every permission and every service list (whose rows count
 * tools by level) is read again too.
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
      toast.success(DONE[decision]);
    },
    onError: (error, { decision }) => {
      const id = requestIdOf(error);
      toast.error(
        approvalRefusalWords(error, decision),
        id ? { description: `Request id ${id}` } : undefined,
      );
    },
    onSettled: (_answer, _error, { decision }) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.v2.approvals.root() }),
        qc.invalidateQueries({ queryKey: queryKeys.v2.activity.root() }),
        ...(decision === "always_allow"
          ? [
              qc.invalidateQueries({
                queryKey: queryKeys.v2.permissions.root(),
              }),
              qc.invalidateQueries({ queryKey: queryKeys.v2.services.root() }),
            ]
          : []),
      ]),
  });
};
