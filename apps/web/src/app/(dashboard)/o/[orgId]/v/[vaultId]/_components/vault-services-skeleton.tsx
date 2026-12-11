import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TableSkeleton } from "@/lib/screens/skeletons/table-skeleton";

/**
 * A vault's Services while it loads, shaped like `VaultServicesScreen`:
 * the title with the menu and Add service, then the list.
 */
export const VaultServicesSkeleton = () => (
  <ScreenSkeleton label="Loading services">
    <PageHeader
      title="Services"
      action={
        <div aria-hidden="true" className="flex items-center gap-2">
          <Skeleton className="size-8" />
          <Skeleton className="h-8 w-28" />
        </div>
      }
    />
    {/* As wide as the services table, at most. */}
    <div className="w-full max-w-[60rem]">
      <TableSkeleton rows={4} />
    </div>
  </ScreenSkeleton>
);
