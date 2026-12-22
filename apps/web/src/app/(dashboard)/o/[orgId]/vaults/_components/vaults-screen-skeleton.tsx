import { Plus } from "lucide-react";
import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { VaultsGridSkeleton } from "./vaults-grid-skeleton";
import { VaultsViewToggleSkeleton } from "./vaults-view-toggle-skeleton";

/**
 * Vaults while the page loads, shaped like `VaultsScreen`: its real title
 * (it never changes), New vault at its own size, the search and view
 * toggle, and the grid of cards it opens on.
 */
export const VaultsScreenSkeleton = () => (
  <ScreenSkeleton label="Loading vaults">
    <PageHeader
      title="Vaults"
      action={<ButtonSkeleton label="New vault" icon={Plus} />}
    />
    <div className="flex items-center justify-between gap-3">
      <Skeleton className="h-9 w-full rounded-md sm:max-w-xs" />
      <VaultsViewToggleSkeleton />
    </div>
    <VaultsGridSkeleton />
  </ScreenSkeleton>
);
