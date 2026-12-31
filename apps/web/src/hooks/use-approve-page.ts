"use client";

import {
  queryOptions,
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import type { QueryKeys } from "@/lib/api/keys";
import { session, sessionOrNull } from "@/lib/api/approve-link";
import {
  decide,
  list,
  type V2Approval,
  type V2ApprovalDecision,
} from "@/lib/api/v2-approvals";
import { vaultLinkReads } from "@/lib/api/vault-links";
import {
  resolveApproveLink,
  type ApproveLinkTarget,
} from "@/lib/dashboard/vault-link";
import { retryUnlessRefused } from "@/lib/screens/refusals";
import { isNotOver } from "@/lib/screens/sessions/session-words";

/**
 * The hooks of the approve page (`/approve/<vaultId>/<sessionId>`). Its
 * address names no organization, so the lookup finds the vault's, and
 * every read and the answer after it name that one in the call. Refusals
 * are shown on the page itself, so none of these raises a toast.
 */

/** How often the page looks for a request, while its tab shows. */
const APPROVE_REFETCH_MS = 3_000;

/** The answers this page gives: none of them changes a permission. */
export type ApproveDecision = Extract<
  V2ApprovalDecision,
  "approve" | "deny" | "approve_command"
>;

/** What of a request says how an answer to it ends, as it stood on the
 *  card the person answered. */
export type AnsweredCard = Pick<
  V2Approval,
  "kept" | "command" | "commandReadsOnly" | "commandOnly"
>;

/** How long the session's answer counts as fresh. The lookup has just
 *  read it, so the page does not ask for it a second time on opening. */
const APPROVE_SESSION_FRESH_MS = 10_000;

/** The read behind `useSessionWaiting`: what waits on the vault. An
 *  answer younger than the next look is not asked for again, so the card
 *  is drawn from the read the lookup started. */
const waitingRead = (queryKeys: QueryKeys, orgId: string, vaultId: string) =>
  queryOptions({
    queryKey: queryKeys.v2.approve.waiting(orgId, vaultId),
    queryFn: () => list(vaultId, orgId),
    staleTime: APPROVE_REFETCH_MS,
  });

/**
 * What the link opens, asked of `/v2` once: the vault's organization and
 * the session, as the API answered them, or null when the page is not this
 * person's to see. The session it read is kept as the answer of
 * `useApproveSession`. Once the vault answers as the person's, what waits
 * on it is read beside the session rather than after it, so the card is
 * one round trip nearer. A vault that is not the person's is never asked
 * for it. No retry by itself: a failed lookup reads as not available, and
 * the page's Try again asks once more.
 */
export const useApproveLink = (vaultId: string, sessionId: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: queryKeys.v2.approve.link(vaultId, sessionId),
    queryFn: async (): Promise<ApproveLinkTarget | null> => {
      const found = await resolveApproveLink(vaultId, sessionId, {
        me: vaultLinkReads.me,
        vault: async (askedVaultId, orgId) => {
          const answer = await vaultLinkReads.vault(askedVaultId, orgId);
          if (answer.status === 200 && answer.id)
            void queryClient.prefetchQuery(
              waitingRead(queryKeys, orgId, answer.id),
            );
          return answer;
        },
        session: sessionOrNull,
      });
      if (found === null) return null;
      const { session: read, ...target } = found;
      queryClient.setQueryData(
        queryKeys.v2.approve.session(target.orgId, target.sessionId),
        read,
      );
      return target;
    },
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
};

/** The session that asks: its name, its vault's name, its mark and
 *  whether it is over. The lookup's read is its first answer. It is read
 *  again every 10 seconds while the tab shows and the session is not over,
 *  so one that ends while the page is open (its time ran out, a person
 *  ended it) says so instead of waiting for requests that cannot come, and
 *  after an answer that was refused. */
export const useApproveSession = (target: ApproveLinkTarget | null) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.approve.session(
      target?.orgId ?? "",
      target?.sessionId ?? "",
    ),
    queryFn: target ? () => session(target.sessionId, target.orgId) : skipToken,
    staleTime: APPROVE_SESSION_FRESH_MS,
    refetchInterval: (query) =>
      query.state.data && !isNotOver(query.state.data)
        ? false
        : APPROVE_SESSION_FRESH_MS,
    refetchIntervalInBackground: false,
    retry: retryUnlessRefused,
  });
};

/** A time that cannot be read sorts last. */
const heldAt = (approval: Pick<V2Approval, "createdAt">): number => {
  const at = approval.createdAt ? Date.parse(approval.createdAt) : NaN;
  return Number.isNaN(at) ? Infinity : at;
};

/**
 * The waiting requests of one session out of its vault's list, oldest
 * first: the one that runs out first is the one to answer first. Requests
 * of the vault's other sessions are not this page's.
 */
const waitingOfSession = (
  approvals: readonly V2Approval[],
  sessionId: string,
): V2Approval[] =>
  approvals
    .filter((approval) => approval.sessionId === sessionId)
    .sort((a, b) => heldAt(a) - heldAt(b) || a.id.localeCompare(b.id));

/**
 * The requests of the session that wait for an answer, read again every 3
 * seconds while the tab shows, not while it is hidden, and at once when it
 * shows again. A read that fails keeps the last answer, so a request on
 * the card stays.
 */
export const useSessionWaiting = (target: ApproveLinkTarget) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    ...waitingRead(queryKeys, target.orgId, target.vaultId),
    select: (page) => waitingOfSession(page.data, target.sessionId),
    refetchInterval: APPROVE_REFETCH_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
    retry: retryUnlessRefused,
  });
};

/**
 * Approves or denies one waiting request, or approves the command it came
 * from, in the vault's organization.
 * What waits is read again whatever the answer was: a refused answer often
 * means the request is gone. The organization's own lists of approvals
 * and Activity are marked old too, as the dashboard's answer marks them,
 * so its bell and Activity, opened from here, say what came of it.
 * `onAnswered` is told of an answer that went through, here and not at
 * the call: it is heard even when the card that sent it is gone by then.
 * It is given the card as it stood at the click (`card`), since the list
 * can let go of the request before the answer's own reply lands.
 */
export const useAnswerRequest = (
  target: ApproveLinkTarget,
  onAnswered: (
    approvalId: string,
    decision: ApproveDecision,
    card: AnsweredCard,
  ) => void,
) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      approval,
      decision,
    }: {
      approval: Pick<V2Approval, "id" | "vaultId">;
      decision: ApproveDecision;
      /** The request as the person saw it when they answered. */
      card: AnsweredCard;
    }) => decide(approval, decision, target.orgId),
    onSuccess: (_answer, { approval, decision, card }) =>
      onAnswered(approval.id, decision, card),
    // A refusal may mean the session is over: its state is read again.
    onError: () =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.v2.approve.session(target.orgId, target.sessionId),
      }),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.approve.waiting(target.orgId, target.vaultId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.approvals.root(target.orgId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.activity.root(target.orgId),
        }),
      ]),
  });
};
