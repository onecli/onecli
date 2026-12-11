import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TableSkeleton } from "@/lib/screens/skeletons/table-skeleton";
import { RequestsBoxSkeleton } from "./requests-box-skeleton";
import { TileSkeleton } from "./tile-skeleton";
import { TotalsStrip } from "./totals-strip";
import { OVERVIEW_NUMBERS } from "./vault-overview-words";

/**
 * A vault's Overview while it loads, shaped like `VaultOverviewScreen`:
 * the tile and name with the menu, the four numbers, the requests chart
 * and the newest activity. The route's `loading.tsx` and the screen's own first read draw
 * this one picture.
 */
export const VaultOverviewSkeleton = () => (
  <ScreenSkeleton label="Loading vault">
    <div className="flex items-start justify-between gap-4">
      <div aria-hidden="true" className="flex min-w-0 items-center gap-3">
        <Skeleton className="size-9 shrink-0" />
        <Skeleton className="h-6 w-44 max-w-full" />
      </div>
      <Skeleton aria-hidden="true" className="size-8 shrink-0" />
    </div>
    <div aria-hidden="true" className="flex min-w-0 flex-col gap-5">
      <TotalsStrip>
        {OVERVIEW_NUMBERS.map((label) => (
          <TileSkeleton key={label} label={label} />
        ))}
      </TotalsStrip>
      <RequestsBoxSkeleton />
      <div className="flex flex-col gap-3">
        <Skeleton className="h-5 w-32" />
        <TableSkeleton rows={4} />
      </div>
    </div>
  </ScreenSkeleton>
);
