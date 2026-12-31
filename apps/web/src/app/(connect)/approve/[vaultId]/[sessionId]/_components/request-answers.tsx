"use client";

import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import type { ApproveDecision } from "@/hooks/use-approve-page";
import type { V2Approval } from "@/lib/api/v2-approvals";
import {
  isSending,
  SENDING_NOW,
  sendFailureWords,
} from "@/lib/screens/activity/approval-standing";
import {
  APPROVE_THE_COMMAND,
  APPROVING_THE_COMMAND,
  hasCommand,
} from "@/lib/screens/activity/command-words";
import { CardPart } from "./card-part";

export interface RequestAnswersProps {
  approval: V2Approval;
  /** No answer can be given now. */
  off: boolean;
  /** The answer on its way for this request. Null: none. */
  sending: ApproveDecision | null;
  /** Why the last answer to this request did not go through. */
  refusal: string | null;
  onAnswer: (decision: ApproveDecision) => void;
}

/** 40px for a mouse, 44px for a finger. Its words wrap when they must. */
const ANSWER_CLASS =
  "h-auto min-h-10 py-2 font-medium whitespace-normal pointer-coarse:min-h-11";

/**
 * The foot of the card: Deny and Approve, side by side and equally wide.
 * It stays at the bottom of the screen while a long request scrolls above
 * it, so the answers are always in reach.
 *
 * A request that came from a command has a lesser answer under the two:
 * Approve the command, which lets the agent run it once. One OneCLI could
 * not keep (`commandOnly`) has no Approve, and that is its main answer.
 * One that was approved and is being sent has no answer left. What went
 * wrong with the last answer is said here, over the buttons.
 */
export const RequestAnswers = ({
  approval,
  off,
  sending,
  refusal,
  onAnswer,
}: RequestAnswersProps) => {
  const failure = sendFailureWords(approval);
  const answer = (decision: ApproveDecision) => () => {
    if (!off) onAnswer(decision);
  };
  const command = hasCommand(approval) ? (
    <Button
      type="button"
      variant={approval.commandOnly ? "default" : "outline"}
      className={cn(ANSWER_CLASS, !approval.commandOnly && "col-span-2")}
      loading={sending === "approve_command"}
      disabled={off}
      onClick={answer("approve_command")}
    >
      {sending === "approve_command"
        ? APPROVING_THE_COMMAND
        : APPROVE_THE_COMMAND}
    </Button>
  ) : null;

  return (
    <CardPart className="bg-card sticky bottom-0 z-10 flex flex-col gap-3 border-t">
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
      {isSending(approval) ? (
        <p role="status" className="text-sm font-medium">
          {SENDING_NOW}
        </p>
      ) : (
        <div className="grid grid-cols-2 gap-2.5">
          <Button
            type="button"
            variant="outline"
            className={ANSWER_CLASS}
            loading={sending === "deny"}
            disabled={off}
            onClick={answer("deny")}
          >
            {sending === "deny" ? "Denying…" : "Deny"}
          </Button>
          {approval.commandOnly ? null : (
            <Button
              type="button"
              className={ANSWER_CLASS}
              loading={sending === "approve"}
              disabled={off}
              onClick={answer("approve")}
            >
              {sending === "approve" ? "Approving…" : "Approve"}
            </Button>
          )}
          {command}
        </div>
      )}
    </CardPart>
  );
};
