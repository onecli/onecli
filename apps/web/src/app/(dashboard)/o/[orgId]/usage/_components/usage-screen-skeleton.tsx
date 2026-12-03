import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { UsageNavSkeleton } from "@/lib/screens/usage/usage-nav-skeleton";

/**
 * Usage while the page loads, shaped like `UsageScreen`: the title,
 * Dashboard | Activity with the filters, the tiles, the chart and the two
 * breakdowns.
 */
export const UsageScreenSkeleton = () => (
  <ScreenSkeleton label="Loading usage">
    <PageHeader title="Usage" />
    <div className="-mt-2 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <UsageNavSkeleton current="usage" />
      <div aria-hidden="true" className="flex flex-wrap items-center gap-2">
        <Skeleton className="h-9 w-40 rounded-md" />
        <Skeleton className="h-9 w-40 rounded-md" />
      </div>
    </div>
    <div aria-hidden="true" className="flex flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-3 sm:gap-4">
        <Skeleton className="h-[86px] w-full" />
        <Skeleton className="h-[86px] w-full" />
        <Skeleton className="h-[86px] w-full" />
      </div>
      <Skeleton className="h-72 w-full" />
      <div className="grid gap-4 lg:grid-cols-2">
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    </div>
  </ScreenSkeleton>
);
