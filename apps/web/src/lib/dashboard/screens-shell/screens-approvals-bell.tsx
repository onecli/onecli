"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Bell } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@onecli/ui/components/popover";
import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  useDecideV2Approval,
  useV2Approvals,
  useV2ApprovalsCount,
} from "@/hooks/use-v2-approvals";
import { screenPath, screensOrgId } from "@/lib/navigation";
import { WaitingRequestRow } from "@/lib/screens/activity/waiting-request-row";

/** The words a screen reader says for the bell, from the count. */
const waitingLabel = (count: number): string =>
  count === 0
    ? "No requests waiting on you"
    : count === 1
      ? "1 request waiting on you"
      : `${count} requests waiting on you`;

/**
 * The 3.0 top bar's bell: how many requests wait on the person in this
 * organization (`GET /v2/approvals`), with a badge when any do. It opens
 * a small list of them, each with Deny and Approve, and a link to the
 * Activity page. Drawn on the `/o/<orgId>` screens only; elsewhere the
 * older bell keeps its place.
 */
export const ScreensApprovalsBell = () => {
  const orgId = screensOrgId(usePathname());
  const waiting = useV2ApprovalsCount(orgId !== null);
  const [open, setOpen] = useState(false);
  if (orgId === null) return null;
  const count = waiting.data ?? 0;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="relative"
          aria-label={waitingLabel(count)}
          title={waitingLabel(count)}
        >
          <Bell className="size-4" aria-hidden="true" />
          {count > 0 ? (
            <span
              data-slot="waiting-badge"
              aria-hidden="true"
              className="bg-ask absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-none px-1 text-[10px] leading-none font-semibold text-black tabular-nums"
            >
              {count > 9 ? "9+" : count}
            </span>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Requests waiting on you"
        className="w-[min(24rem,calc(100vw-1rem))] p-0"
      >
        {open ? <WaitingList orgId={orgId} /> : null}
      </PopoverContent>
    </Popover>
  );
};

/** What the bell opens: the waiting requests, or a line saying none do. */
const WaitingList = ({ orgId }: { orgId: string }) => {
  const waiting = useV2Approvals(null);
  const decide = useDecideV2Approval();
  const rows = waiting.data?.data ?? [];
  return (
    <div className="flex flex-col">
      <div className="flex items-center justify-between border-b px-4 py-3">
        <h2 className="text-sm font-medium">
          {waiting.isPending
            ? "Requests waiting on you"
            : waitingLabel(rows.length)}
        </h2>
        <Link
          href={screenPath(orgId, "activity")}
          className="text-brand-ink text-xs font-medium hover:underline"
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
      ) : rows.length === 0 ? (
        <p className="text-muted-foreground px-4 py-6 text-center text-sm">
          Nothing is waiting on you. When an agent&apos;s request needs your OK,
          it shows here.
        </p>
      ) : (
        <ul className="divide-border-soft max-h-96 divide-y overflow-y-auto">
          {rows.map((approval) => (
            <WaitingRequestRow
              key={approval.id}
              approval={approval}
              decide={decide}
              layout="compact"
            />
          ))}
        </ul>
      )}
    </div>
  );
};
