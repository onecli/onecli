"use client";

import Link from "next/link";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { screenPath } from "@/lib/navigation";
import {
  logHref,
  usageSpan,
  vaultActivityHref,
} from "@/lib/screens/activity/log-href";
import { failedToShow, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { OverviewCard } from "./overview-card";
import { useOverviewUsage } from "./overview-reads";
import { OVERVIEW_DAYS } from "./overview-requests";
import { RequestsChartSkeleton } from "./requests-chart-skeleton";
import { RequestsLegend } from "./requests-legend";
import { StackedRequests } from "./stacked-requests";

export interface RequestsBoxProps {
  orgId: string;
  vaultId: string;
}

/**
 * The vault Overview's requests chart: the vault's last 14 days, stacked
 * by result, with the totals under it. A bar opens the vault's Activity
 * over its day; a total opens it over the 14 days at that result; the
 * span opens Usage on this vault. With no requests it draws the empty
 * chart at the same height, with zeros in the legend, so the page keeps
 * its shape when the first ones arrive. It loads, fails and retries on
 * its own, so the rest of the Overview never waits on it.
 */
export const RequestsBox = ({ orgId, vaultId }: RequestsBoxProps) => {
  const usage = useOverviewUsage(vaultId);
  const span = usageSpan(usage.data?.byDay ?? []);
  // The chart's Blocked holds rate limited too; the log filters one result
  // at a time, so that total links only when it is all `blocked`.
  const rateLimited =
    usage.data?.byResult.find((row) => row.result === "rate_limited")?.count ??
    0;
  const days = `Last ${OVERVIEW_DAYS} days`;

  return (
    <OverviewCard
      title="Requests"
      aside={
        usage.data && usage.data.total > 0 ? (
          <Link
            // Usage over what the box counts: this vault, the same days.
            href={logHref(screenPath(orgId, "usage"), new URLSearchParams(), {
              vault: vaultId,
              days: String(OVERVIEW_DAYS),
            })}
            className={TEXT_LINK_CLASS}
          >
            {days}
          </Link>
        ) : (
          <span>{days}</span>
        )
      }
    >
      {failedToShow(usage) ? (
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
            dayHref={(date) =>
              vaultActivityHref(orgId, vaultId, { days: { first: date } })
            }
          />
          <RequestsLegend
            byDay={usage.data.byDay}
            resultHref={(result) =>
              result === "blocked" && rateLimited > 0
                ? null
                : vaultActivityHref(orgId, vaultId, { result, ...span })
            }
          />
        </div>
      )}
    </OverviewCard>
  );
};
