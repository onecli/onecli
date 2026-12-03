"use client";

import { Check, CheckCheck, X } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { cn } from "@onecli/ui/lib/utils";
import { useAlwaysAllow, useDecideApprovals } from "@/hooks/use-approvals";
import { useOrgMembership } from "@/hooks/use-org";
import { offersAlwaysAllow, type PendingApproval } from "@/lib/api/approvals";

export type CardDecision = "approve" | "always" | "deny";

interface ApprovalActionsProps {
  /** Every request the card decides: each button covers all of them. */
  approvals: Pick<
    PendingApproval,
    "id" | "method" | "path" | "summary" | "grantTool"
  >[];
  size?: "xs" | "sm" | "default";
  /** Render compact icon-only buttons (for the Activity table's narrow cell). */
  iconOnly?: boolean;
  /** Approve is held (a batch still arriving): only Deny is offered. */
  approveHeld?: boolean;
  /** Replaces the card's own click (a grouped card reveals hidden rows
   *  before approving). Return false to stop the decision. */
  onBeforeDecide?: (decision: CardDecision) => boolean;
  onResolved?: (decision: CardDecision) => void;
  className?: string;
}

/** Whether "Always allow" shows for these requests: every one names a
 *  grant tool the click flips (the Manage permissions row that held it), none
 *  reaches another person, and the reviewer may write policy (an org admin). */
export const useOffersAlwaysAllow = (
  approvals: Pick<
    PendingApproval,
    "method" | "path" | "summary" | "grantTool"
  >[],
): boolean => {
  const { data: membership } = useOrgMembership();
  return membership?.isAdmin === true && offersAlwaysAllow(approvals);
};

/**
 * Every approval card's three buttons, left to right: Deny, Allow once,
 * Always allow (the primary, rightmost). Each covers every request the card
 * shows. Always allow is hidden when a request names no permission to flip
 * or reaches another person, and for a reviewer who is not an admin; Allow
 * once is then the primary.
 */
export const ApprovalActions = ({
  approvals,
  size = "sm",
  iconOnly = false,
  approveHeld = false,
  onBeforeDecide,
  onResolved,
  className,
}: ApprovalActionsProps) => {
  const decideMutation = useDecideApprovals();
  const alwaysMutation = useAlwaysAllow();
  const always = useOffersAlwaysAllow(approvals);
  const ids = approvals.map((a) => a.id);
  const pending = decideMutation.isPending || alwaysMutation.isPending;
  const denyLoading =
    decideMutation.isPending && decideMutation.variables?.decision === "deny";
  const approveLoading =
    decideMutation.isPending &&
    decideMutation.variables?.decision === "approve";
  const disabled = pending || ids.length === 0;

  const submit = (decision: CardDecision) => {
    if (onBeforeDecide && !onBeforeDecide(decision)) return;
    if (decision === "always") {
      alwaysMutation.mutate(
        { ids },
        {
          onSuccess: ({ failed }) => {
            if (failed.length === 0) onResolved?.(decision);
          },
        },
      );
      return;
    }
    if (!onResolved) {
      decideMutation.mutate({ ids, decision });
      return;
    }
    decideMutation.mutate(
      { ids, decision },
      {
        onSuccess: ({ failed }) => {
          if (failed.length === 0) onResolved(decision);
        },
      },
    );
  };

  if (iconOnly) {
    return (
      <div className={cn("flex items-center gap-1", className)}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              disabled={disabled}
              loading={denyLoading}
              onClick={() => submit("deny")}
              className="text-destructive hover:text-destructive"
            >
              {!denyLoading && <X className="size-3.5" />}
              <span className="sr-only">Deny</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent>Deny</TooltipContent>
        </Tooltip>
        {always && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                disabled={disabled || approveHeld}
                loading={approveLoading}
                onClick={() => submit("approve")}
              >
                {!approveLoading && <Check className="size-3.5" />}
                <span className="sr-only">Allow once</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>Allow once</TooltipContent>
          </Tooltip>
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              disabled={disabled || approveHeld}
              loading={always ? alwaysMutation.isPending : approveLoading}
              onClick={() => submit(always ? "always" : "approve")}
              className="text-emerald-600 hover:text-emerald-600 dark:text-emerald-500"
            >
              {!(always ? alwaysMutation.isPending : approveLoading) &&
                (always ? (
                  <CheckCheck className="size-3.5" />
                ) : (
                  <Check className="size-3.5" />
                ))}
              <span className="sr-only">
                {always ? "Always allow" : "Allow once"}
              </span>
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {always ? "Always allow" : "Allow once"}
          </TooltipContent>
        </Tooltip>
      </div>
    );
  }

  return (
    <div className={cn("flex items-center gap-2", className)}>
      <Button
        variant="outline"
        size={size}
        disabled={disabled}
        loading={denyLoading}
        onClick={() => submit("deny")}
        className="text-destructive hover:text-destructive"
      >
        {!denyLoading && <X className="size-3.5" />}
        Deny
      </Button>
      {always ? (
        <>
          <Button
            variant="outline"
            size={size}
            disabled={disabled || approveHeld}
            loading={approveLoading}
            onClick={() => submit("approve")}
          >
            {!approveLoading && <Check className="size-3.5" />}
            Allow once
          </Button>
          <Button
            size={size}
            disabled={disabled || approveHeld}
            loading={alwaysMutation.isPending}
            onClick={() => submit("always")}
          >
            {!alwaysMutation.isPending && <CheckCheck className="size-3.5" />}
            Always allow
          </Button>
        </>
      ) : (
        <Button
          size={size}
          disabled={disabled || approveHeld}
          loading={approveLoading}
          onClick={() => submit("approve")}
        >
          {!approveLoading && <Check className="size-3.5" />}
          Allow once
        </Button>
      )}
    </div>
  );
};
