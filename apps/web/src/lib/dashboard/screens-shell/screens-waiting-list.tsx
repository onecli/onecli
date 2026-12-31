"use client";

import { activityHref } from "@/lib/screens/activity/log-href";
import Link from "next/link";
import { useV2Approvals } from "@/hooks/use-v2-approvals";
import { WaitingRequestList } from "@/lib/screens/activity/waiting-request-list";
import { WaitingRequestSkeleton } from "@/lib/screens/activity/waiting-request-skeleton";
import { useOpenVaultId } from "./use-open-vault";
import { waitingLabel } from "./screens-waiting-words";

export interface ScreensWaitingListProps {
  orgId: string;
}

/** What the bell opens: the waiting requests, or a line saying none do. */
export const ScreensWaitingList = ({ orgId }: ScreensWaitingListProps) => {
  const held = useV2Approvals(null);
  const vaultId = useOpenVaultId(orgId);
  const rows = held.data?.data ?? [];
  const waiting = { isPending: held.isPending, isError: held.isError };
  const total = rows.length;
  // The held calls say a cut with `truncated` (their answer has no
  // cursor). When there are more, the title says so.
  const more = held.data?.truncated === true;
  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 border-b px-4 py-3 pointer-coarse:py-0">
        <h2 className="text-sm font-medium">
          {waiting.isPending
            ? "Requests waiting on you"
            : waitingLabel(total, more)}
        </h2>
        {/* The open vault's requests, or every vault's before one is known. */}
        <Link
          href={activityHref(orgId, { vault: vaultId })}
          className="text-brand-ink inline-flex shrink-0 items-center text-xs font-medium hover:underline pointer-coarse:min-h-11"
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
          <WaitingRequestSkeleton />
          <WaitingRequestSkeleton />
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
          namesVault
          className="min-h-0 overflow-y-auto overscroll-contain"
        />
      )}
    </div>
  );
};
