"use client";

import { activityHref } from "@/lib/screens/activity/log-href";
import Link from "next/link";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useDecideV2Approval, useV2Approvals } from "@/hooks/use-v2-approvals";
import { WaitingRequestList } from "@/lib/screens/activity/waiting-request-list";
import { useOpenVaultId } from "./use-open-vault";
import { ScreensWaitingApproval } from "./screens-waiting-approval";
import { waitingLabel } from "./screens-waiting-words";

export interface ScreensWaitingListProps {
  orgId: string;
}

/** What the bell opens: the waiting requests, or a line saying none do. */
export const ScreensWaitingList = ({ orgId }: ScreensWaitingListProps) => {
  const held = useV2Approvals(null);
  const vaultId = useOpenVaultId(orgId);
  const decide = useDecideV2Approval();
  const rows = held.data?.data ?? [];
  const waiting = { isPending: held.isPending, isError: held.isError };
  const total = rows.length;
  // The held calls say a cut with `truncated` (their answer has no
  // cursor). When there are more, the title says so.
  const more = held.data?.truncated === true;
  return (
    <div className="flex flex-col">
      <div className="flex items-center justify-between border-b px-4 py-3">
        <h2 className="text-sm font-medium">
          {waiting.isPending
            ? "Requests waiting on you"
            : waitingLabel(total, more)}
        </h2>
        {/* The open vault's requests, or every vault's before one is known. */}
        <Link
          href={activityHref(orgId, { vault: vaultId })}
          className="text-brand-ink touch-reach text-xs font-medium hover:underline"
        >
          All activity
        </Link>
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
              <div className="flex items-start justify-between gap-2">
                <div className="flex flex-col gap-1">
                  <Skeleton className="h-4 w-28" />
                  <Skeleton className="h-3 w-16" />
                </div>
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
        <WaitingRequestList
          approvals={rows}
          list="every vault"
          className="max-h-96 overflow-y-auto"
        >
          {(approval, over) => (
            <ScreensWaitingApproval
              key={approval.id}
              approval={approval}
              over={over}
              decide={decide}
            />
          )}
        </WaitingRequestList>
      )}
    </div>
  );
};
