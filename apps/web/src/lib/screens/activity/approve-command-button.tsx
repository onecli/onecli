"use client";

import { Button } from "@onecli/ui/components/button";
import type { useDecideV2Approval } from "@/hooks/use-v2-approvals";
import {
  APPROVE_THE_COMMAND,
  APPROVING_THE_COMMAND,
  type WithCommand,
} from "./command-words";

export interface ApproveCommandButtonProps {
  /** A waiting request that names the command it came from. */
  approval: WithCommand;
  /** It no longer waits: the button stays, and takes no press. */
  over: boolean;
  /** The shared answer mutation: one answer at a time. */
  decide: ReturnType<typeof useDecideV2Approval>;
  className?: string;
}

/**
 * The lesser answer to a waiting request that came from a command: approve
 * the whole command for one run, in place of this one call. For a request
 * OneCLI could not keep (`commandOnly`) there is no Approve, and this is
 * the main answer. Whoever may approve may use it. The API decides again:
 * a refusal is said in a toast.
 */
export const ApproveCommandButton = ({
  approval,
  over,
  decide,
  className,
}: ApproveCommandButtonProps) => {
  const busy =
    decide.isPending &&
    decide.variables?.approval.id === approval.id &&
    decide.variables.decision === "approve_command";
  return (
    <Button
      size="sm"
      variant={approval.commandOnly ? "default" : "outline"}
      className={className}
      disabled={over || decide.isPending}
      loading={busy}
      onClick={() => decide.mutate({ approval, decision: "approve_command" })}
    >
      {busy ? APPROVING_THE_COMMAND : APPROVE_THE_COMMAND}
    </Button>
  );
};
