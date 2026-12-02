import { Skeleton } from "@onecli/ui/components/skeleton";
import { TableSkeleton } from "@/lib/screens/skeletons/table-skeleton";
import { UsageNavSkeleton } from "@/lib/screens/usage/usage-nav-skeleton";

/**
 * Usage's Activity log while it loads, under the page's title: Dashboard
 * | Activity with the four filters, then the requests.
 */
export const ActivityLogSkeleton = () => (
  <div aria-busy="true" className="flex flex-col gap-4">
    <span className="sr-only">Loading requests</span>
    <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
      <UsageNavSkeleton current="activity" />
      <div aria-hidden="true" className="flex flex-wrap items-center gap-2">
        <Skeleton className="h-9 w-44 rounded-md" />
        <Skeleton className="h-9 w-44 rounded-md" />
        <Skeleton className="h-9 w-44 rounded-md" />
        <Skeleton className="h-9 w-40 rounded-md" />
      </div>
    </div>
    <TableSkeleton rows={8} />
  </div>
);
