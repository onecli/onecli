"use client";

import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import type { useDecideV2Approval } from "@/hooks/use-v2-approvals";
import type { V2Approval } from "@/lib/api/v2-approvals";
import { requestWords, shortId, waitedFor } from "./activity-words";
import { AlwaysAllowButton } from "./always-allow-button";
import {
  APPROVED,
  isSending,
  SENDING_NOW,
  sendFailureWords,
} from "./approval-standing";
import { canAlwaysAllow } from "./always-allowable";
import { ApprovalCommand } from "./approval-command";
import { ApproveCommandButton } from "./approve-command-button";
import {
  approveCommandWords,
  COULD_NOT_KEEP,
  hasCommand,
} from "./command-words";
import { MethodWord } from "./method-word";
import { useCanAlwaysAllow } from "./use-can-always-allow";

export interface WaitingRequestRowProps {
  approval: V2Approval;
  /** It was answered, or its time ran out, while its row keeps its place
   *  (`WaitingRequestList`): it says so in place of how long it waited,
   *  and its buttons take no press. */
  over: boolean;
  /** The shared answer mutation: one answer at a time. */
  decide: ReturnType<typeof useDecideV2Approval>;
  /** `compact`: the bell's stacked row. `wide`: the Activity box's grid row. */
  layout: "compact" | "wide";
  /** Given in a list of more than one vault's requests (the bell): the
   *  row says which vault. */
  vaultName?: string;
}

/**
 * One request waiting on the person: which agent, what for, the raw
 * request, how long it has waited, and Deny and Approve. A request that
 * uses a tool of an app also offers Always allow, named by that tool, to
 * the people the API lets use it (`useCanAlwaysAllow`). A request that
 * came from a command shows the command, offers Approve the command to
 * whoever may approve, and says what that lets through. One OneCLI could
 * not keep has no Approve and no Always allow: a line says why, and
 * Approve the command is its main answer. A request that was approved and
 * is being sent says so in place of its answers, and one
 * whose last approval could not reach the service says so under it. A row
 * that only keeps its place (`over`) says what is still true of it: that it
 * was approved, and nothing about trying again. The bell and the Activity
 * page's waiting box draw the same row.
 */
export const WaitingRequestRow = ({
  approval,
  over,
  decide,
  layout,
  vaultName,
}: WaitingRequestRowProps) => {
  const wide = layout === "wide";
  const mayAlwaysAllow = useCanAlwaysAllow();
  const busy = (decision: "approve" | "deny") =>
    decide.isPending &&
    decide.variables?.approval.id === approval.id &&
    decide.variables.decision === decision;

  // A row that only keeps its place offers no answer, so it does not say
  // "Approve to try again" either.
  const failure = over ? null : sendFailureWords(approval);

  const waited = over ? (
    <span className="text-muted-foreground shrink-0 text-xs whitespace-nowrap">
      No longer waiting
    </span>
  ) : approval.createdAt ? (
    <time
      dateTime={approval.createdAt}
      className="text-muted-foreground shrink-0 text-xs whitespace-nowrap"
    >
      {waitedFor(approval.createdAt)}
    </time>
  ) : null;
  // The name is cut to its box, so its title carries all of it. A name is
  // a label two sessions can share, so the start of the session's id
  // under it tells which one asks.
  const name = approval.sessionName ?? "Removed session";
  const session = (
    <div className="min-w-0">
      <p className="truncate text-sm font-medium" title={name}>
        {name}
      </p>
      {approval.sessionId ? (
        <p className="text-muted-foreground truncate font-mono text-xs">
          {shortId(approval.sessionId)}
        </p>
      ) : null}
    </div>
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
        <MethodWord method={approval.request.method} /> {approval.request.host}
        {approval.request.path}
      </p>
      {hasCommand(approval) ? (
        <>
          <ApprovalCommand command={approval.command} className="mt-2" />
          {over || isSending(approval) ? null : (
            <>
              {approval.commandOnly ? (
                <p className="mt-1 text-xs wrap-anywhere">{COULD_NOT_KEEP}</p>
              ) : null}
              <p className="text-muted-foreground mt-1 text-xs wrap-anywhere">
                {approveCommandWords(approval)}
              </p>
            </>
          )}
        </>
      ) : null}
      {failure !== null ? (
        <p role="status" className="text-destructive mt-1 text-xs">
          {failure}
        </p>
      ) : null}
    </div>
  );
  const answers = isSending(approval) ? (
    <p role="status" className="text-muted-foreground text-xs">
      {over ? APPROVED : SENDING_NOW}
    </p>
  ) : (
    <>
      <Button
        size="sm"
        variant="outline"
        className="text-destructive-foreground"
        disabled={over || decide.isPending}
        loading={busy("deny")}
        onClick={() => decide.mutate({ approval, decision: "deny" })}
      >
        {busy("deny") ? "Denying…" : "Deny"}
      </Button>
      {mayAlwaysAllow && canAlwaysAllow(approval) ? (
        <AlwaysAllowButton approval={approval} over={over} decide={decide} />
      ) : null}
      {hasCommand(approval) ? (
        <ApproveCommandButton approval={approval} over={over} decide={decide} />
      ) : null}
      {approval.commandOnly ? null : (
        <Button
          size="sm"
          disabled={over || decide.isPending}
          loading={busy("approve")}
          onClick={() => decide.mutate({ approval, decision: "approve" })}
        >
          {busy("approve") ? "Approving…" : "Approve"}
        </Button>
      )}
    </>
  );

  if (!wide) {
    return (
      <li className="flex flex-col gap-2 px-4 py-3">
        <div className="flex items-baseline justify-between gap-2">
          {session}
          {waited}
        </div>
        {vaultName ? (
          <p
            className="text-muted-foreground truncate text-xs"
            title={`On ${vaultName}`}
          >
            On {vaultName}
          </p>
        ) : null}
        {request}
        <div className="flex flex-wrap justify-end gap-2">{answers}</div>
      </li>
    );
  }

  return (
    <li className="grid gap-3 px-4 py-3 sm:grid-cols-[10rem_1fr_auto] sm:items-center">
      <div className="flex min-w-0 items-start gap-2.5">
        <span
          className={cn(
            "mt-1.5 size-2 shrink-0 rounded-none",
            over ? "bg-border" : "bg-ask",
          )}
          aria-hidden="true"
        />
        {session}
      </div>
      {request}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {waited}
        {answers}
      </div>
    </li>
  );
};
