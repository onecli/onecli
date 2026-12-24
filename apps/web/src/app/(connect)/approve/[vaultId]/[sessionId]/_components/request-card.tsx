"use client";

import { Button } from "@onecli/ui/components/button";
import { useReadFirst } from "@/app/(connect)/_components/use-read-first";
import type { ApproveDecision } from "@/hooks/use-approve-page";
import type { ApproveSession } from "@/lib/api/approve-link";
import type { V2Approval } from "@/lib/api/v2-approvals";
import { PageCard } from "@/lib/components/page-card";
import { bareHost } from "@/lib/screens/activity/activity-words";
import { ApprovalCommand } from "@/lib/screens/activity/approval-command";
import {
  isSending,
  SENDING_NOW,
  sendFailureWords,
} from "@/lib/screens/activity/approval-standing";
import {
  APPROVE_THE_COMMAND,
  APPROVING_THE_COMMAND,
  approveCommandWords,
  COULD_NOT_KEEP,
  hasCommand,
} from "@/lib/screens/activity/command-words";
import { MethodWord } from "@/lib/screens/activity/method-word";
import {
  actionWords,
  moreWaiting,
  ONLY_WHAT_YOU_EXPECT,
  readsAsTime,
} from "./approve-words";
import { RequestWho } from "./request-who";
import { TimeLeft } from "./time-left";

export interface RequestCardProps {
  approval: V2Approval;
  session: Pick<ApproveSession, "name" | "kind" | "vault" | "startedBy">;
  /** How many more requests of the session wait after this one. */
  moreAfter: number;
  /** An answer is on its way, for this request or another: no second one
   *  is sent. */
  busy: boolean;
  /** The answer on its way for this request. Null: none. */
  sending: ApproveDecision | null;
  /** Why the last answer to this request did not go through. */
  refusal: string | null;
  /** Bound by the page to the request drawn here. */
  onAnswer: (decision: ApproveDecision) => void;
}

/**
 * One waiting request, explained: who asks and who started it, what it
 * wants to do, the request itself in full, what it would do as rows to
 * read, how long is left, then Deny and Approve. Nothing is cut or folded
 * away: this is what the person reads before answering.
 *
 * A request that came from a command (`onecli exec`) shows the command as
 * the agent gave it, and a lesser answer beside Approve: Approve the
 * command, which lets the agent run it once. A line under the answers
 * says what that lets through. A request OneCLI could not keep
 * (`commandOnly`) cannot be sent, so it has no Approve: a line over the
 * answers says why, and Approve the command is the main answer.
 *
 * What was sent is read as it was sent: the request's line and each value
 * are marked `translate="no"`, so a browser that translates the page
 * leaves a host, a path, a name and an amount alone.
 *
 * Deny and Approve stay for as long as the request is on the card,
 * whatever the count says: the count is the device's clock, which can be
 * wrong, and the gateway's list is the truth. A request that is in the
 * last read still waits. One that really ran out is refused by the API,
 * and the next read takes its card away.
 *
 * A request that was approved and is being sent has no Deny and Approve:
 * a line says it is on its way. One whose last approval could not reach
 * the service says so over its buttons, and Approve tries again.
 *
 * There is no Always allow here: that changes a permission, and this page
 * answers one request.
 *
 * A card's Deny and Approve are off for its first second on screen, so a
 * click never answers a request the person has not read. A card can
 * appear under a click meant for something else: the command line tool
 * opens this page by itself, in front of what the person was doing, the
 * second click of a double click lands on the next request, and a request
 * can leave by itself just as the person clicks. The page gives each
 * request its own card (keyed by the request's id), so the second starts
 * with it, and the card comes in with a short rise, so a new request reads
 * as new.
 */
export const RequestCard = ({
  approval,
  session,
  moreAfter,
  busy,
  sending,
  refusal,
  onAnswer,
}: RequestCardProps) => {
  const read = useReadFirst(approval.id);
  const off = busy || !read;
  const { request, expiresAt, createdAt } = approval;
  const more = moreWaiting(moreAfter);
  const failure = sendFailureWords(approval);

  return (
    <PageCard
      aria-label="The request"
      className="border-ask-border motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-200 motion-safe:ease-out"
    >
      <RequestWho session={session} />

      <div className="flex min-w-0 flex-col gap-4 p-5">
        <h2 className="text-lg font-semibold tracking-tight wrap-anywhere">
          {actionWords(request)}
        </h2>
        <p
          translate="no"
          className="bg-muted/60 text-muted-foreground px-3 py-2 font-mono text-xs break-all"
        >
          <MethodWord method={request.method} /> {bareHost(request.host)}
          {request.path}
        </p>
        {hasCommand(approval) ? (
          <ApprovalCommand command={approval.command} />
        ) : null}
        {request.details.length > 0 ? (
          <dl className="flex min-w-0 flex-col gap-3">
            {request.details.map((detail, index) => (
              // The rows have no id, and a label can repeat.
              <div key={index} className="flex min-w-0 flex-col gap-0.5">
                <dt className="text-muted-foreground text-xs wrap-anywhere">
                  {detail.label}
                </dt>
                <dd
                  translate="no"
                  className="whitespace-pre-wrap wrap-anywhere"
                >
                  {detail.text}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        {readsAsTime(expiresAt) ? (
          <TimeLeft expiresAt={expiresAt} createdAt={createdAt} />
        ) : null}
        {failure !== null ? (
          <p role="status" className="text-destructive text-sm">
            {failure}
          </p>
        ) : null}
        {refusal !== null ? (
          <p role="alert" className="text-destructive text-sm">
            {refusal}
          </p>
        ) : null}
      </div>

      <div className="bg-muted/40 flex flex-col gap-3 border-t px-5 py-4">
        {isSending(approval) ? (
          <p role="status" className="text-sm font-medium">
            {SENDING_NOW}
          </p>
        ) : (
          <>
            {approval.commandOnly ? (
              <p className="text-sm wrap-anywhere">{COULD_NOT_KEEP}</p>
            ) : null}
            {/* On a phone they stack, the main answer on top, under the thumb. */}
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                type="button"
                variant="outline"
                className="max-sm:h-11"
                loading={sending === "deny"}
                disabled={off}
                onClick={() => {
                  if (!off) onAnswer("deny");
                }}
              >
                {sending === "deny" ? "Denying…" : "Deny"}
              </Button>
              {hasCommand(approval) ? (
                <Button
                  type="button"
                  variant={approval.commandOnly ? "default" : "outline"}
                  className="max-sm:h-11"
                  loading={sending === "approve_command"}
                  disabled={off}
                  onClick={() => {
                    if (!off) onAnswer("approve_command");
                  }}
                >
                  {sending === "approve_command"
                    ? APPROVING_THE_COMMAND
                    : APPROVE_THE_COMMAND}
                </Button>
              ) : null}
              {approval.commandOnly ? null : (
                <Button
                  type="button"
                  className="max-sm:h-11"
                  loading={sending === "approve"}
                  disabled={off}
                  onClick={() => {
                    if (!off) onAnswer("approve");
                  }}
                >
                  {sending === "approve" ? "Approving…" : "Approve"}
                </Button>
              )}
            </div>
            <p className="text-muted-foreground text-xs">
              {ONLY_WHAT_YOU_EXPECT}
            </p>
            {hasCommand(approval) ? (
              <p className="text-muted-foreground text-xs wrap-anywhere">
                {approveCommandWords(approval)}
              </p>
            ) : null}
          </>
        )}
        {more !== null ? (
          <p className="text-muted-foreground text-xs">{more}</p>
        ) : null}
      </div>
    </PageCard>
  );
};
