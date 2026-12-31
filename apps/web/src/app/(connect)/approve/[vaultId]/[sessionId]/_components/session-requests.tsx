"use client";

import { useState } from "react";
import { ConnectMain } from "@/app/(connect)/_components/connect-main";
import {
  useAnswerRequest,
  useSessionWaiting,
  type AnsweredCard,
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

/** The request on the card, and what of it says how an answer ends:
 *  its command, whether it only reads as the API says (`commandReadsOnly`),
 *  and whether OneCLI kept it or it waits on its open connection. */
interface Shown extends AnsweredCard {
  id: string;
}

/** What of a request says how an answer ends, and nothing else of it. */
const cardOf = ({
  kept,
  command,
  commandReadsOnly,
  commandOnly,
}: AnsweredCard): AnsweredCard => ({
  kept,
  command,
  commandReadsOnly,
  commandOnly,
});

/** A command approved here: its text, whether the approval covers
 *  changes too (the answered request did not only read), and whether the
 *  answered request waited on its open connection. */
interface ApprovedCommand {
  command: string;
  writes: boolean;
  held: boolean;
}

/**
 * What the page says of an answer, from the card as it stood when the
 * person answered: the list can let go of the request before the answer's
 * reply lands. Approving the command of a request that waits on its open
 * connection sends that request. One OneCLI kept is not sent, and neither
 * is one it could not keep.
 */
const answerOf = (decision: ApproveDecision, card: AnsweredCard): Answer => {
  if (decision === "approve") return "approved";
  if (decision === "deny") return "denied";
  return card.kept || card.commandOnly
    ? "command_approved"
    : "command_approved_sent";
};

/** Whether a card that left did so with the command approved here. An
 *  approval given on a request that only reads ends only reads: a change
 *  of the same command still waits. And it ends only requests that wait
 *  the way the answered one did: one given on a request that waits on its
 *  connection lets that run's waiting connections go, and one given on a
 *  request OneCLI kept ends the kept ones. The others still wait. */
const leftWithCommand = (
  card: Shown,
  approved: ApprovedCommand | null,
): boolean =>
  approved !== null &&
  card.command === approved.command &&
  (approved.writes || card.commandReadsOnly) &&
  approved.held === !card.kept;

/** The requests answered here, each with when its answer went through. */
const NONE_ANSWERED: ReadonlyMap<string, number> = new Map();

/**
 * What waits for one live session, one request at a time, oldest first.
 * After an answer the next request shows at once, under a line that says
 * what just happened. After the last one the page says it is done, and
 * keeps looking: a new request brings the card back. A request that leaves
 * with no answer from this page (it ran out, or someone else answered)
 * leaves a line that says so. A request approved here that could not be
 * sent comes back on the card, with a line that says so. Approving a
 * command answers the waiting requests of that command the approval
 * covers, so those leave with it and none of them reads as gone. One it
 * does not cover (a change, when the answered request only reads) stays
 * on the page.
 */
export const SessionRequests = ({ target, session }: SessionRequestsProps) => {
  // Answered here: kept off the card even if a read that was already on
  // its way still lists it, and while it is being sent.
  const [answered, setAnswered] = useState(NONE_ANSWERED);
  /** What last happened to the request that was on the card. */
  const [last, setLast] = useState<Answer | "gone" | null>(null);
  /** The request on the card at the last draw. */
  const [shown, setShown] = useState<Shown | null>(null);
  /** The command approved by the last answer given here. Null: that
   *  answer was for one request. Kept only to tell which requests left
   *  with it. */
  const [approvedCommand, setApprovedCommand] =
    useState<ApprovedCommand | null>(null);

  const waiting = useSessionWaiting(target);
  // `card` is the request as it stood at the click, never the card drawn
  // now: a read can take the request off the page before this is heard.
  const answer = useAnswerRequest(target, (approvalId, decision, card) => {
    setAnswered((ids) => new Map(ids).set(approvalId, Date.now()));
    setLast(answerOf(decision, card));
    setApprovedCommand(
      decision === "approve_command" && card.command !== null
        ? {
            command: card.command,
            writes: !card.commandReadsOnly,
            held: !card.kept,
          }
        : null,
    );
  });

  const rows = (waiting.data ?? []).filter((row) => {
    const answeredAt = answered.get(row.id);
    // Back again: a read made after the answer says the approval could
    // not reach the service, and the request waits once more.
    return (
      answeredAt === undefined ||
      (waiting.dataUpdatedAt > answeredAt &&
        row.state === "waiting" &&
        row.sendFailure !== null)
    );
  });
  const current = rows[0];
  const currentId = current?.id ?? null;
  const sentId = answer.variables?.approval.id ?? null;

  if (currentId !== null && answered.has(currentId)) {
    // The request on the card is one that came back: it is not answered
    // any more, and what was said of its answer no longer holds.
    setAnswered((ids) => {
      const still = new Map(ids);
      still.delete(currentId);
      return still;
    });
    setLast(null);
  } else if (currentId !== (shown?.id ?? null)) {
    if (shown === null) {
      // A request arrived on a page that showed none: what happened to an
      // earlier one is no longer news.
      setLast(null);
    } else {
      // Ours: answered here, or its answer is on its way (the gateway can
      // let go of it before the answer's own reply lands).
      // Or it left with the command approved here.
      const ours =
        answered.has(shown.id) ||
        (sentId === shown.id && !answer.isError) ||
        leftWithCommand(shown, approvedCommand);
      if (!ours && !rows.some((row) => row.id === shown.id)) setLast("gone");
    }
    setShown(current ? { id: current.id, ...cardOf(current) } : null);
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
  const answeredAs = last === "gone" ? null : last;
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
        {answeredAs !== null ? (
          <AnswerDone
            answer={answeredAs}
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
      {answeredAs !== null ? (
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
          {ANSWERED_LINE[answeredAs]}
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
        // The id sent is the one of the request drawn on this card, and
        // so is what the done state is told of it: bound here at the draw,
        // never read off the list at the click or after it.
        onAnswer={(decision) =>
          answer.mutate({
            approval: { id: current.id, vaultId: current.vaultId },
            decision,
            card: cardOf(current),
          })
        }
      />
    </ConnectMain>
  );
};
