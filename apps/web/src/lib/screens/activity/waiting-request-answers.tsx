"use client";

import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import type { useDecideV2Approval } from "@/hooks/use-v2-approvals";
import type { V2Approval, V2ApprovalDecision } from "@/lib/api/v2-approvals";
import { APPROVED, isSending, SENDING_NOW } from "./approval-standing";
import { ApproveCommandButton } from "./approve-command-button";
import { ApproveMoreMenu } from "./approve-more-menu";
import { hasCommand } from "./command-words";

export interface WaitingRequestAnswersProps {
  approval: V2Approval;
  /** It no longer waits: the buttons stay, and take no press. */
  over: boolean;
  /** The shared answer mutation: one answer at a time. */
  decide: ReturnType<typeof useDecideV2Approval>;
}

/** 28px for a mouse, 44px for a finger. */
const ANSWER_CLASS = "pointer-coarse:h-11";

/**
 * The answers of one waiting request in a list: Deny and Approve, with an
 * arrow beside Approve for the answers that let through more than this
 * request (`ApproveMoreMenu`). One OneCLI could not keep has no Approve:
 * Approve the command is its main answer. One that is being sent has no
 * answer left, and says so.
 */
export const WaitingRequestAnswers = ({
  approval,
  over,
  decide,
}: WaitingRequestAnswersProps) => {
  if (isSending(approval))
    return (
      <p role="status" className="text-muted-foreground text-xs">
        {over ? APPROVED : SENDING_NOW}
      </p>
    );

  const sent =
    decide.isPending && decide.variables?.approval.id === approval.id
      ? decide.variables.decision
      : null;
  const disabled = over || decide.isPending;
  const answer = (decision: V2ApprovalDecision) => {
    if (disabled) return;
    decide.mutate({ approval, decision });
  };

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        className={ANSWER_CLASS}
        disabled={disabled}
        loading={sent === "deny"}
        onClick={() => answer("deny")}
      >
        {sent === "deny" ? "Denying…" : "Deny"}
      </Button>
      {approval.commandOnly ? (
        hasCommand(approval) ? (
          <ApproveCommandButton
            approval={approval}
            over={over}
            decide={decide}
            className={ANSWER_CLASS}
          />
        ) : null
      ) : (
        // As wide without the arrow as with it: the answers of one row
        // stand under those of the row above.
        <div className="flex min-w-24 pointer-coarse:min-w-29">
          <Button
            size="sm"
            className={cn("grow", ANSWER_CLASS)}
            disabled={disabled}
            loading={sent !== null && sent !== "deny"}
            onClick={() => answer("approve")}
          >
            {sent !== null && sent !== "deny" ? "Approving…" : "Approve"}
          </Button>
          <ApproveMoreMenu
            approval={approval}
            disabled={disabled}
            onAnswer={answer}
          />
        </div>
      )}
    </>
  );
};
