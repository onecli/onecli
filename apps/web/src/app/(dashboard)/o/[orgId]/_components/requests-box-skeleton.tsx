import { OverviewCard } from "./overview-card";
import { OVERVIEW_DAYS } from "./overview-requests";
import { RequestsChartSkeleton } from "./requests-chart-skeleton";

/** The requests card while the page loads: its title and span, and the
 *  chart's placeholder at the chart's height. */
export const RequestsBoxSkeleton = () => (
  <OverviewCard title="Requests" aside={<span>Last {OVERVIEW_DAYS} days</span>}>
    <RequestsChartSkeleton />
  </OverviewCard>
);
