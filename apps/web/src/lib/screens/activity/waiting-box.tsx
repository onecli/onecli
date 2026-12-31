"use client";

import { Button } from "@onecli/ui/components/button";
import { useDecideV2Approval, useV2Approvals } from "@/hooks/use-v2-approvals";
import { waitingTitle } from "./activity-words";
import { WaitingRequestList } from "./waiting-request-list";
import { WaitingRequestRow } from "./waiting-request-row";

export interface WaitingBoxProps {
  /** The page's Vault filter: only that vault's waiting requests. */
  vault: string | null;
  /** The page's Session filter: only that session's. */
  session: string | null;
}

/**
 * The requests the gateway holds for this person's answer, above the log:
 * who asked, what for, how long ago, Deny and Approve. Shown only when
 * something waits, so it never sits empty. The bell draws the same rows; an
 * answer here refreshes both.
 */
export const WaitingBox = ({ vault, session }: WaitingBoxProps) => {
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
          {waiting.isFetching ? "Trying again…" : "Try again"}
        </Button>
      </section>
    );
  }

  const rows = (waiting.data?.data ?? []).filter(
    (approval) => !session || approval.sessionId === session,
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
      <WaitingRequestList
        approvals={rows}
        list={JSON.stringify([vault, session])}
      >
        {(approval, over) => (
          <WaitingRequestRow
            key={approval.id}
            approval={approval}
            over={over}
            decide={decide}
            layout="wide"
          />
        )}
      </WaitingRequestList>
    </section>
  );
};
