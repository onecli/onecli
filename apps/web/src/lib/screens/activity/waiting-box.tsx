"use client";

import { Button } from "@onecli/ui/components/button";
import { useLate } from "@/hooks/use-late";
import { useV2Approvals } from "@/hooks/use-v2-approvals";
import { waitingTitle } from "./activity-words";
import { WaitingRequestList } from "./waiting-request-list";

/** The longest the page under the box is held back. */
export const FIRST_ANSWER_MS = 1_000;

export interface WaitingBoxProps {
  /** The page's Vault filter: only that vault's waiting requests. */
  vault: string | null;
  /** The page's Session filter: only that session's. */
  session: string | null;
  /** The page under the box. */
  children: React.ReactNode;
  /** `children` while they load. */
  skeleton: React.ReactNode;
}

/**
 * The requests the gateway holds for this person's answer, on a vault's
 * Overview and above the log, each as the bell draws it. Shown only when
 * something waits, so it never sits empty. An answer here refreshes the
 * bell too.
 *
 * It stands over the rest of the page (`children`). Until the first answer
 * nobody knows whether that starts here or under the box, so its skeleton
 * is drawn, and what a person reads is not pushed down. A read that failed,
 * or takes longer than a second, holds nothing back.
 */
export const WaitingBox = ({
  vault,
  session,
  children,
  skeleton,
}: WaitingBoxProps) => {
  const waiting = useV2Approvals(vault);
  const late = useLate(FIRST_ANSWER_MS);

  if (waiting.isPending && waiting.failureCount === 0 && !late)
    return (
      <div aria-busy="true">
        {skeleton}
        <span className="sr-only">Loading requests</span>
      </div>
    );

  const rows = (waiting.data?.data ?? []).filter(
    (approval) => !session || approval.sessionId === session,
  );

  return (
    <>
      {waiting.isError ? (
        <section
          aria-label="Requests waiting on you"
          className="border-ask-border bg-ask-wash text-ask-foreground flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm"
        >
          <span>Could not check for requests waiting on you.</span>
          <Button
            size="sm"
            className="pointer-coarse:min-h-11"
            variant="outline"
            onClick={() => void waiting.refetch()}
            loading={waiting.isFetching}
          >
            {waiting.isFetching ? "Trying again…" : "Try again"}
          </Button>
        </section>
      ) : rows.length > 0 ? (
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
            namesVault={vault === null}
          />
        </section>
      ) : null}
      {children}
    </>
  );
};
