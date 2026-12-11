import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { IDENTITIES_INTRO } from "@/lib/screens/identities/identity-words";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TableSkeleton } from "@/lib/screens/skeletons/table-skeleton";

/**
 * A vault's Identities while it loads, shaped like `VaultIdentitiesScreen`:
 * the title with its line and New identity, then the list. The computers
 * under it are left out: that list is not drawn when it is empty.
 */
export const VaultIdentitiesSkeleton = () => (
  <ScreenSkeleton label="Loading identities">
    <PageHeader
      title="Identities"
      description={IDENTITIES_INTRO}
      action={
        <div aria-hidden="true">
          <Skeleton className="h-8 w-32" />
        </div>
      }
    />
    <TableSkeleton rows={3} />
  </ScreenSkeleton>
);
