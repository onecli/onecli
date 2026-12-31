import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";

const TILES = [0, 1, 2];
const LEGEND = [0, 1, 2];

/** A line of text's box, with its placeholder in the middle. */
const line = (height: string) => cn("flex items-center", height);

/**
 * Usage's counts while they load, shaped like `UsageBody`: the three
 * tiles and the chart a day in their own cards, each line the height of
 * its text (a tile's number, its caption, the chart's title and legend),
 * then the "By" cards in their two columns. The page's loading screen and
 * the page's own first read draw this one, so nothing moves between them.
 * Hidden from a screen reader: the caller says it is loading.
 */
export const UsageBodySkeleton = () => (
  <div aria-hidden="true" className="flex flex-col gap-4">
    <div className="grid gap-3 sm:grid-cols-3 sm:gap-4">
      {TILES.map((tile) => (
        // As `UsageTiles` draws a tile: the number over its caption.
        <div
          key={tile}
          className="bg-card flex flex-col items-center gap-1 rounded-lg border px-4 py-5"
        >
          <span className={line("h-8 sm:h-9")}>
            <Skeleton className="h-6 w-16 sm:h-7" />
          </span>
          <span className={line("h-4")}>
            <Skeleton className="h-3 w-28" />
          </span>
        </div>
      ))}
    </div>
    {/* As `UsageBody` draws the chart: its title, the bars, the legend. */}
    <div className="bg-card flex flex-col gap-4 rounded-lg border p-4">
      <span className={line("h-5")}>
        <Skeleton className="h-4 w-32" />
      </span>
      <div className="flex flex-col gap-3">
        <Skeleton className="h-48 w-full sm:h-56" />
        <span className={line("h-4 gap-4")}>
          {LEGEND.map((key) => (
            <Skeleton key={key} className="h-3 w-16" />
          ))}
        </span>
      </div>
    </div>
    <div className="grid gap-4 lg:grid-cols-2">
      <Skeleton className="h-40 w-full" />
      <Skeleton className="h-40 w-full" />
    </div>
  </div>
);
