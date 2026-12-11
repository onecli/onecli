"use client";

import Link from "next/link";
import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  BELL_ACCESS_REFETCH_MS,
  useAnswerAccessRequest,
  useWaitingAccessRequests,
} from "@/hooks/use-access-requests";
import { useDecideV2Approval, useV2Approvals } from "@/hooks/use-v2-approvals";
import { vaultPath } from "@/lib/navigation";
import { useOpenVaultId } from "./use-open-vault";
import { ScreensWaitingApproval } from "./screens-waiting-approval";
import { ScreensWaitingRequest } from "./screens-waiting-request";
import { waitingLabel } from "./screens-waiting-words";

export interface ScreensWaitingListProps {
  orgId: string;
}

/** What the bell opens: the waiting requests, or a line saying none do. */
export const ScreensWaitingList = ({ orgId }: ScreensWaitingListProps) => {
  const held = useV2Approvals(null);
  const asked = useWaitingAccessRequests(null, {
    every: BELL_ACCESS_REFETCH_MS,
  });
  const vaultId = useOpenVaultId(orgId);
  const decide = useDecideV2Approval();
  const answer = useAnswerAccessRequest();
  const rows = held.data?.data ?? [];
  const requests = asked.data?.data ?? [];
  const waiting = {
    isPending: held.isPending || asked.isPending,
    isError: held.isError || asked.isError,
  };
  const total = rows.length + requests.length;
  // Neither read is all there is: the held calls say a cut with
  // `truncated` (their answer has no cursor), the access requests with a
  // next page. When either has more, the title says so.
  const more =
    held.data?.truncated === true || (asked.data?.nextCursor ?? null) !== null;
  return (
    <div className="flex flex-col">
      <div className="flex items-center justify-between border-b px-4 py-3">
        <h2 className="text-sm font-medium">
          {waiting.isPending
            ? "Requests waiting on you"
            : waitingLabel(total, more)}
        </h2>
        {vaultId !== null ? (
          <Link
            href={vaultPath(orgId, vaultId, "activity")}
            className="text-brand-ink text-xs font-medium hover:underline"
          >
            All activity
          </Link>
        ) : null}
      </div>
      {waiting.isError ? (
        <p className="text-destructive px-4 py-6 text-center text-sm">
          Could not check for requests waiting on you.
        </p>
      ) : waiting.isPending ? (
        <ul aria-busy="true" className="divide-border-soft divide-y">
          <li className="sr-only">Loading requests waiting on you</li>
          {[0, 1].map((key) => (
            <li
              key={key}
              aria-hidden="true"
              className="flex flex-col gap-2 px-4 py-3"
            >
              <div className="flex items-baseline justify-between gap-2">
                <Skeleton className="h-4 w-28" />
                <Skeleton className="h-3 w-12" />
              </div>
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-3 w-full" />
              <div className="flex justify-end gap-2">
                <Skeleton className="h-8 w-16" />
                <Skeleton className="h-8 w-20" />
              </div>
            </li>
          ))}
        </ul>
      ) : total === 0 ? (
        <p className="text-muted-foreground px-4 py-6 text-center text-sm">
          Nothing is waiting on you. When an agent&apos;s request needs your OK,
          it shows here.
        </p>
      ) : (
        <ul className="divide-border-soft max-h-96 divide-y overflow-y-auto">
          {requests.map((request) => (
            <ScreensWaitingRequest
              key={request.id}
              orgId={orgId}
              request={request}
              answer={answer}
            />
          ))}
          {rows.map((approval) => (
            <ScreensWaitingApproval
              key={approval.id}
              approval={approval}
              decide={decide}
            />
          ))}
        </ul>
      )}
    </div>
  );
};
