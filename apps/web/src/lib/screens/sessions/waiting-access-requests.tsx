"use client";

import { useEffect, useRef } from "react";
import { Button } from "@onecli/ui/components/button";
import {
  useAnswerAccessRequest,
  useWaitingAccessRequests,
} from "@/hooks/use-access-requests";
import { useApps } from "@/hooks/use-apps";
import { isNotYours } from "@/lib/screens/refusals";
import { AccessRequestCard } from "./access-request-card";
import { waitingAccessTitle } from "./access-request-words";

export interface WaitingAccessRequestsProps {
  orgId: string;
  vault: { id: string; name: string };
  /** Only what this session asked for (its own page). */
  sessionId?: string;
  /** The request a link named (`?request=`): marked, and scrolled to once. */
  markedId?: string | null;
}

/**
 * What agent sessions asked for on a vault and nobody answered yet, as
 * cards: on the Overview (every session's) and on a session's own page
 * (that session's). Shown only when something waits, so it never sits
 * empty.
 */
export const WaitingAccessRequests = ({
  orgId,
  vault,
  sessionId,
  markedId = null,
}: WaitingAccessRequestsProps) => {
  const waiting = useWaitingAccessRequests(vault.id, { sessionId });
  const answer = useAnswerAccessRequest();
  const rows = waiting.data?.data ?? [];
  const more = (waiting.data?.nextCursor ?? null) !== null;
  const needsCatalogue = rows.some(
    (request) => request.kind === "service" && request.service === null,
  );
  const apps = useApps({ enabled: needsCatalogue, vaultId: vault.id });

  // A link that names a request brings it into view, once it is drawn.
  const box = useRef<HTMLElement>(null);
  const shown = rows.some((request) => request.id === markedId);
  const scrolled = useRef<string | null>(null);
  useEffect(() => {
    if (!shown || markedId === null || scrolled.current === markedId) return;
    scrolled.current = markedId;
    box.current
      ?.querySelector('[aria-current="true"]')
      ?.scrollIntoView({ block: "center" });
  }, [shown, markedId]);

  // The vault is no longer the person's to use (403, or 404 from another
  // organization): nothing waits on them here. The page's own read of the
  // vault says so, and offering "Try again" would promise what cannot work.
  if (isNotYours(waiting.error)) return null;

  if (waiting.isError)
    return (
      <section
        aria-label="Access requests waiting on you"
        className="border-ask-border bg-ask-wash text-ask-foreground flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm"
      >
        <span>Could not check for access requests waiting on you.</span>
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

  if (rows.length === 0) return null;

  return (
    <section
      ref={box}
      aria-label="Access requests waiting on you"
      className="border-ask-border bg-card overflow-hidden rounded-lg border"
    >
      <h2 className="text-ask-foreground border-ask-border/60 border-b px-4 py-3 text-sm font-medium">
        {waitingAccessTitle(rows.length, more)}
      </h2>
      <ul className="divide-border-soft divide-y">
        {rows.map((request) => (
          <AccessRequestCard
            key={request.id}
            orgId={orgId}
            request={request}
            vaultName={vault.name}
            apps={apps.data}
            answer={answer}
            linkSession={sessionId === undefined}
            marked={request.id === markedId}
          />
        ))}
      </ul>
    </section>
  );
};
