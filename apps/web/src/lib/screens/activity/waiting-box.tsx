"use client";

import { Button } from "@onecli/ui/components/button";
import { useDecideV2Approval, useV2Approvals } from "@/hooks/use-v2-approvals";
import { WaitingRequestRow } from "./waiting-request-row";

export interface WaitingBoxProps {
  /** The page's Vault filter: only that vault's waiting requests. */
  vault: string | null;
  /** The page's Agent filter: only that agent's. */
  agent: string | null;
}

/** "1 request waiting on you", "3 requests waiting on you". */
export const waitingTitle = (count: number): string =>
  `${count} ${count === 1 ? "request" : "requests"} waiting on you`;

/**
 * The requests the gateway holds for this person's answer, above the log:
 * who asked, what for, how long ago, Deny and Approve. Shown only when
 * something waits, so it never sits empty. The bell draws the same rows; an
 * answer here refreshes both.
 */
export const WaitingBox = ({ vault, agent }: WaitingBoxProps) => {
  const waiting = useV2Approvals(vault);
  const decide = useDecideV2Approval();

  if (waiting.isError) {
    return (
      <section
        aria-label="Requests waiting on you"
        className="border-ask-border bg-ask-wash text-ask-foreground flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm"
      >
        <span>Could not check for requests waiting on you.</span>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void waiting.refetch()}
          loading={waiting.isFetching}
        >
          {waiting.isFetching ? "Trying again..." : "Try again"}
        </Button>
      </section>
    );
  }

  const rows = (waiting.data?.data ?? []).filter(
    (approval) => !agent || approval.agentId === agent,
  );
  if (rows.length === 0) return null;

  return (
    <section
      aria-label="Requests waiting on you"
      className="border-ask-border bg-card overflow-hidden rounded-lg border"
    >
      <h2 className="text-ask-foreground border-ask-border/60 border-b px-4 py-3 text-sm font-medium">
        {waitingTitle(rows.length)}
      </h2>
      <ul className="divide-border-soft divide-y">
        {rows.map((approval) => (
          <WaitingRequestRow
            key={approval.id}
            approval={approval}
            decide={decide}
            layout="wide"
          />
        ))}
      </ul>
    </section>
  );
};
