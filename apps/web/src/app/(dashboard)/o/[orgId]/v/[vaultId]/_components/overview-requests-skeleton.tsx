import { Skeleton } from "@onecli/ui/components/skeleton";
import { ActivityTableSkeleton } from "@/lib/screens/activity/activity-table-skeleton";
import { OVERVIEW_ACTIVITY_ROWS } from "./overview-requests";
import { RequestsBoxSkeleton } from "./requests-box-skeleton";

/**
 * The Overview's requests while they load: the chart, then Newest activity
 * with its link and the log's five rows. The page's own skeleton draws it,
 * and so does the page until it knows whether something waits on the
 * person, so nothing moves between the two. Hidden from a screen reader:
 * the caller says it is loading.
 */
export const OverviewRequestsSkeleton = () => (
  <div aria-hidden="true" className="flex min-w-0 flex-col gap-5">
    <RequestsBoxSkeleton />
    <div className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-4">
        <h2 className="text-base font-medium">Newest activity</h2>
        <Skeleton className="h-4 w-16" />
      </div>
      <ActivityTableSkeleton rows={OVERVIEW_ACTIVITY_ROWS} />
    </div>
  </div>
);
