"use client";

import { ChevronDown } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";
import type { V2Approval, V2ApprovalDecision } from "@/lib/api/v2-approvals";
import { AlwaysAllowItem } from "./always-allow-item";
import { canAlwaysAllow } from "./always-allowable";
import {
  APPROVE_THE_COMMAND,
  approveCommandWords,
  hasCommand,
} from "./command-words";
import { useCanAlwaysAllow } from "./use-can-always-allow";

export interface ApproveMoreMenuProps {
  approval: V2Approval;
  /** No answer can be given now, from a menu already open too. */
  disabled: boolean;
  onAnswer: (
    decision: Extract<V2ApprovalDecision, "always_allow" | "approve_command">,
  ) => void;
}

/**
 * The answers that let through more than this one request, behind an arrow
 * beside Approve: the whole command it came from, and Always allow for the
 * tool it uses. Each changes what an agent may do after this, so each is a
 * second click away and says what it does. Not drawn when the request
 * offers neither.
 */
export const ApproveMoreMenu = ({
  approval,
  disabled,
  onAnswer,
}: ApproveMoreMenuProps) => {
  const mayAlwaysAllow = useCanAlwaysAllow();
  const always = mayAlwaysAllow && canAlwaysAllow(approval) ? approval : null;
  if (always === null && !hasCommand(approval)) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="icon-sm"
          className="border-primary-foreground/30 w-6 border-l pointer-coarse:h-11 pointer-coarse:w-11"
          disabled={disabled}
          aria-label="More ways to approve"
        >
          <ChevronDown className="size-3.5" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        {hasCommand(approval) ? (
          <DropdownMenuItem
            className="flex-col items-start gap-0.5"
            disabled={disabled}
            onSelect={() => onAnswer("approve_command")}
          >
            <span className="font-medium">{APPROVE_THE_COMMAND}</span>
            <span className="text-muted-foreground text-xs">
              {approveCommandWords(approval)}
            </span>
          </DropdownMenuItem>
        ) : null}
        {always ? (
          <AlwaysAllowItem
            approval={always}
            disabled={disabled}
            onSelect={() => onAnswer("always_allow")}
          />
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
