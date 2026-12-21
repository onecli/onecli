"use client";

import { useState } from "react";
import { ConnectMain } from "@/app/(connect)/_components/connect-main";
import {
  useAnswerRequest,
  useSessionWaiting,
  type ApproveDecision,
} from "@/hooks/use-approve-page";
import type { ApproveSession } from "@/lib/api/approve-link";
import { PageTitle } from "@/lib/components/page-title";
import type { ApproveLinkTarget } from "@/lib/dashboard/vault-link";
import { focusOnMount } from "@/lib/focus-on-mount";
import { sessionPath } from "@/lib/navigation";
import { approvalRefusalWords } from "@/lib/screens/activity/approval-refusal";
import { AnswerDone } from "./answer-done";
import { ApproveSkeleton } from "./approve-skeleton";
import {
  ANSWERED_LINE,
  NO_LONGER_WAITING,
  PAGE_TITLE,
  REQUEST_WAITING,
  type Answer,
} from "./approve-words";
import { CheckFailed } from "./check-failed";
import { NothingWaiting } from "./nothing-waiting";
import { RequestCard } from "./request-card";

export interface SessionRequestsProps {
  /** The organization, vault and session, as the API answered them. */
  target: ApproveLinkTarget;
  session: Pick<ApproveSession, "name" | "kind" | "vault" | "startedBy">;
}

const ANSWER_OF: Record<ApproveDecision, Answer> = {
  approve: "approved",
  deny: "denied",
};

const NONE_ANSWERED: ReadonlySet<string> = new Set();

/**
 * What waits for one live session, one request at a time, oldest first.
 * After an answer the next request shows at once, under a line that says
 * what just happened. After the last one the page says it is done, and
 * keeps looking: a new request brings the card back. A request that leaves
 * with no answer from this page (it ran out, or someone else answered)
 * leaves a line that says so.
 */
export const SessionRequests = ({ target, session }: SessionRequestsProps) => {
  // Answered here: kept off the card even if a read that was already on
  // its way still lists it.
  const [answered, setAnswered] = useState(NONE_ANSWERED);
  /** What last happened to the request that was on the card. */
  const [last, setLast] = useState<Answer | "gone" | null>(null);
  /** The request on the card at the last draw. */
  const [shown, setShown] = useState<string | null>(null);

  const waiting = useSessionWaiting(target);
  const answer = useAnswerRequest(target, (approvalId, decision) => {
    setAnswered((ids) => new Set(ids).add(approvalId));
    setLast(ANSWER_OF[decision]);
  });

  const rows = (waiting.data ?? []).filter((row) => !answered.has(row.id));
  const current = rows[0];
  const currentId = current?.id ?? null;
  const sentId = answer.variables?.approval.id ?? null;

  if (currentId !== shown) {
    if (shown === null) {
      // A request arrived on a page that showed none: what happened to an
      // earlier one is no longer news.
      setLast(null);
    } else {
      // Ours: answered here, or its answer is on its way (the gateway can
      // let go of it before the answer's own reply lands).
      const ours = answered.has(shown) || (sentId === shown && !answer.isError);
      if (!ours && !rows.some((row) => row.id === shown)) setLast("gone");
    }
    setShown(currentId);
  }

  if (waiting.isPending) return <ApproveSkeleton />;

  const sessionHref = sessionPath(
    target.orgId,
    target.vaultId,
    target.sessionId,
  );
  const failed = waiting.isError ? (
    <CheckFailed
      checking={waiting.isFetching}
      onRetry={() => void waiting.refetch()}
    />
  ) : null;
  const gone =
    last === "gone" ? (
      <p role="status" className="text-muted-foreground text-sm">
        {NO_LONGER_WAITING}
      </p>
    ) : null;

  if (current === undefined) {
    // The first read failed: nothing is known of what waits.
    if (waiting.data === undefined)
      return (
        <ConnectMain>
          <PageTitle>{PAGE_TITLE}</PageTitle>
          {failed}
        </ConnectMain>
      );
    return (
      <ConnectMain>
        {failed}
        {gone}
        {last === "approved" || last === "denied" ? (
          <AnswerDone
            answer={last}
            sessionName={session.name}
            sessionHref={sessionHref}
          />
        ) : (
          <NothingWaiting
            sessionName={session.name}
            sessionHref={sessionHref}
          />
        )}
      </ConnectMain>
    );
  }

  const sending =
    answer.isPending && sentId === current.id
      ? (answer.variables?.decision ?? null)
      : null;
  const refusal =
    answer.isError && sentId === current.id
      ? approvalRefusalWords(answer.error, answer.variables?.decision ?? "deny")
      : null;

  return (
    <ConnectMain>
      <PageTitle>{REQUEST_WAITING}</PageTitle>
      {failed}
      {gone}
      {last === "approved" || last === "denied" ? (
        // One line for each card it is drawn over, so each answer moves
        // the keyboard here: the button it pressed left with its card.
        // Its key is not the card's own: siblings never share one.
        <p
          key={`answered-${current.id}`}
          role="status"
          tabIndex={-1}
          ref={focusOnMount}
          className="text-muted-foreground text-sm"
        >
          {ANSWERED_LINE[last]}
        </p>
      ) : null}
      <RequestCard
        key={current.id}
        approval={current}
        session={session}
        moreAfter={rows.length - 1}
        busy={answer.isPending}
        sending={sending}
        refusal={refusal}
        // The id sent is the one of the request drawn on this card: bound
        // here at the draw, never read off the list at the click.
        onAnswer={(decision) =>
          answer.mutate({
            approval: { id: current.id, vaultId: current.vaultId },
            decision,
          })
        }
      />
    </ConnectMain>
  );
};
