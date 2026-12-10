import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TableSkeleton } from "@/lib/screens/skeletons/table-skeleton";

/**
 * A vault's Agent sessions while it loads, shaped like
 * `VaultSessionsScreen`: the title, the search row, then the list.
 */
export const VaultSessionsSkeleton = () => (
  <ScreenSkeleton label="Loading agent sessions">
    <PageHeader title="Agent sessions" />
    <div className="flex flex-col gap-4">
      <div aria-hidden="true" className="flex items-center justify-between">
        <Skeleton className="h-8 w-64 max-w-full" />
        <Skeleton className="h-8 w-36" />
      </div>
      <TableSkeleton rows={4} />
    </div>
  </ScreenSkeleton>
);
