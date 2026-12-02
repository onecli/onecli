"use client";

import Link from "next/link";
import { useUsage } from "@/hooks/use-v2-activity";
import { screenPath } from "@/lib/navigation";
import { activityHref, usageSpan } from "@/lib/screens/activity/log-href";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { OverviewCard } from "./overview-card";
import { OVERVIEW_DAYS } from "./overview-requests";
import { RequestsChartSkeleton } from "./requests-chart-skeleton";
import { RequestsLegend } from "./requests-legend";
import { StackedRequests } from "./stacked-requests";

export interface RequestsBoxProps {
  orgId: string;
}

/**
 * The Overview's requests chart: the last 14 days, stacked by result, with
 * the totals under it. A bar opens the log over its day; a total opens it
 * over the 14 days at that result. With no requests it draws the empty
 * chart at the same height, with zeros in the legend, so the page keeps
 * its shape when the first ones arrive. It loads, fails and retries on
 * its own, so the rest of the Overview never waits on it.
 */
export const RequestsBox = ({ orgId }: RequestsBoxProps) => {
  const usage = useUsage(OVERVIEW_DAYS);
  const span = usageSpan(usage.data?.byDay ?? []);
  // The chart's Blocked holds rate limited too; the log filters one result
  // at a time, so that total links only when it is all `blocked`.
  const rateLimited =
    usage.data?.byResult.find((row) => row.result === "rate_limited")?.count ??
    0;

  return (
    <OverviewCard
      title="Requests"
      aside={
        usage.data && usage.data.total > 0 ? (
          <Link
            href={screenPath(orgId, "usage")}
            className="focus-visible:ring-ring rounded-sm outline-none hover:underline focus-visible:ring-2"
          >
            Last {OVERVIEW_DAYS} days
          </Link>
        ) : (
          <span>Last {OVERVIEW_DAYS} days</span>
        )
      }
    >
      {usage.isError ? (
        <ScreenError
          title="Could not load the requests"
          requestId={requestIdOf(usage.error)}
          onRetry={() => void usage.refetch()}
          retrying={usage.isFetching}
        />
      ) : usage.data === undefined ? (
        <RequestsChartSkeleton />
      ) : (
        <div className="flex flex-col gap-3">
          <StackedRequests
            byDay={usage.data.byDay}
            label={`Requests a day by result, last ${OVERVIEW_DAYS} days`}
            dayHref={(date) => activityHref(orgId, { days: { first: date } })}
          />
          <RequestsLegend
            byDay={usage.data.byDay}
            resultHref={(result) =>
              result === "blocked" && rateLimited > 0
                ? null
                : activityHref(orgId, { result, ...span })
            }
          />
        </div>
      )}
    </OverviewCard>
  );
};
