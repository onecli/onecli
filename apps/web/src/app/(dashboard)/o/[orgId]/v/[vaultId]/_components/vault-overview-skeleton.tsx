import { Skeleton } from "@onecli/ui/components/skeleton";
import { VaultShareSkeleton } from "@private/vault-share";
import { ActivityTableSkeleton } from "@/lib/screens/activity/activity-table-skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { OVERVIEW_ACTIVITY_ROWS } from "./overview-requests";
import { RequestsBoxSkeleton } from "./requests-box-skeleton";
import { TileSkeleton } from "./tile-skeleton";
import { TotalsStrip } from "./totals-strip";
import { OVERVIEW_NUMBERS } from "./vault-overview-words";

/**
 * A vault's Overview while it loads, shaped like `VaultOverview`: the tile
 * and name with the menu and Share (in a build that has it), the three
 * numbers, the requests chart,
 * then Newest activity with its link and the log's five rows, drawn by the
 * same pieces the page uses while its parts load. What waits on the person
 * and the card to start a session show only when there is something to
 * say, so the picture leaves them out. The route's `loading.tsx` and the
 * screen's own first read draw this one picture.
 */
export const VaultOverviewSkeleton = () => (
  <ScreenSkeleton label="Loading vault">
    <div className="flex items-start justify-between gap-4">
      <div aria-hidden="true" className="flex min-w-0 items-center gap-3">
        <Skeleton className="size-9 shrink-0" />
        <Skeleton className="h-6 w-44 max-w-full" />
      </div>
      <div aria-hidden="true" className="flex shrink-0 items-center gap-2">
        <Skeleton className="size-7" />
        <VaultShareSkeleton />
      </div>
    </div>
    <div aria-hidden="true" className="flex min-w-0 flex-col gap-5">
      <TotalsStrip>
        {OVERVIEW_NUMBERS.map((label) => (
          <TileSkeleton key={label} label={label} />
        ))}
      </TotalsStrip>
      <RequestsBoxSkeleton />
      <div className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between gap-4">
          <h2 className="text-base font-medium">Newest activity</h2>
          <Skeleton className="h-4 w-16" />
        </div>
        <ActivityTableSkeleton rows={OVERVIEW_ACTIVITY_ROWS} />
      </div>
    </div>
  </ScreenSkeleton>
);
