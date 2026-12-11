import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { USAGE_PAGE_LABELS } from "@/lib/screens/usage/usage-pages";
import { UsageBodySkeleton } from "./usage-body-skeleton";
import { USAGE_DAYS } from "./usage-days";

/**
 * Usage while the page loads, shaped like `UsageScreen`: the title, the
 * Summary | Activity bar, the filters, then the tiles, the chart and the
 * breakdowns.
 */
export const UsageScreenSkeleton = () => (
  <ScreenSkeleton label="Loading usage">
    <PageHeader title="Usage" />
    <SlidingBarSkeleton labels={USAGE_PAGE_LABELS} current={0} />
    <div aria-hidden="true" className="-mt-2 flex flex-wrap items-center gap-2">
      <Skeleton className="h-9 w-40" />
      <Skeleton className="h-9 w-40" />
      <span className="text-muted-foreground px-1 text-sm">
        Last {USAGE_DAYS} days
      </span>
    </div>
    <UsageBodySkeleton />
  </ScreenSkeleton>
);
