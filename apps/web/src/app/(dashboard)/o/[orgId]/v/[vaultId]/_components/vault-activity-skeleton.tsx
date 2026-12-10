import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TableSkeleton } from "@/lib/screens/skeletons/table-skeleton";

/**
 * A vault's Activity while it loads, shaped like `VaultActivityScreen`:
 * the title, the filters row, then the log.
 */
export const VaultActivitySkeleton = () => (
  <ScreenSkeleton label="Loading activity">
    <PageHeader title="Activity" />
    <div className="flex flex-col gap-4">
      <div aria-hidden="true" className="flex flex-wrap items-center gap-2">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-8 w-40" />
      </div>
      <TableSkeleton rows={6} />
    </div>
  </ScreenSkeleton>
);
