"use client";

import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import type { useDecideV2Approval } from "@/hooks/use-v2-approvals";
import type { V2Approval } from "@/lib/api/v2-approvals";
import { requestWords, shortId, waitedFor } from "./activity-words";

export interface WaitingRequestRowProps {
  approval: V2Approval;
  /** The shared Deny / Approve mutation: one answer at a time. */
  decide: ReturnType<typeof useDecideV2Approval>;
  /** `compact`: the bell's stacked row. `wide`: the Activity box's grid row. */
  layout: "compact" | "wide";
}

/**
 * One request waiting on the person: which agent, what for, the raw
 * request, how long it has waited, and Deny and Approve. The bell and the
 * Activity page's waiting box draw the same row.
 */
export const WaitingRequestRow = ({
  approval,
  decide,
  layout,
}: WaitingRequestRowProps) => {
  const wide = layout === "wide";
  const busy = (decision: "approve" | "deny") =>
    decide.isPending &&
    decide.variables?.approval.id === approval.id &&
    decide.variables.decision === decision;

  const waited = approval.createdAt ? (
    <time
      dateTime={approval.createdAt}
      className="text-muted-foreground shrink-0 text-xs whitespace-nowrap"
    >
      {waitedFor(approval.createdAt)}
    </time>
  ) : null;
  const agentName = (
    <p className="truncate text-sm font-medium">
      {approval.agentName ?? "Removed agent"}
    </p>
  );
  const request = (
    <div className="min-w-0">
      {approval.request.action ? (
        <p className={cn("text-sm", wide && "truncate")}>
          {approval.request.action}
        </p>
      ) : null}
      <p
        className="text-muted-foreground truncate font-mono text-xs"
        title={requestWords(approval.request)}
      >
        <span className="text-foreground font-semibold">
          {approval.request.method}
        </span>{" "}
        {approval.request.host}
        {approval.request.path}
      </p>
    </div>
  );
  const answers = (
    <>
      <Button
        size="sm"
        variant="outline"
        className="text-destructive-foreground"
        disabled={decide.isPending}
        loading={busy("deny")}
        onClick={() => decide.mutate({ approval, decision: "deny" })}
      >
        {busy("deny") ? "Denying..." : "Deny"}
      </Button>
      <Button
        size="sm"
        disabled={decide.isPending}
        loading={busy("approve")}
        onClick={() => decide.mutate({ approval, decision: "approve" })}
      >
        {busy("approve") ? "Approving..." : "Approve"}
      </Button>
    </>
  );

  if (!wide) {
    return (
      <li className="flex flex-col gap-2 px-4 py-3">
        <div className="flex items-baseline justify-between gap-2">
          {agentName}
          {waited}
        </div>
        {request}
        <div className="flex justify-end gap-2">{answers}</div>
      </li>
    );
  }

  return (
    <li className="grid gap-3 px-4 py-3 sm:grid-cols-[10rem_1fr_auto] sm:items-center">
      <div className="flex min-w-0 items-start gap-2.5">
        <span
          className="bg-ask mt-1.5 size-2 shrink-0 rounded-none"
          aria-hidden="true"
        />
        <div className="min-w-0">
          {agentName}
          {approval.agentId ? (
            <p className="text-muted-foreground truncate font-mono text-xs">
              {shortId(approval.agentId)}
            </p>
          ) : null}
        </div>
      </div>
      {request}
      <div className="flex items-center justify-end gap-2">
        {waited}
        {answers}
      </div>
    </li>
  );
};
