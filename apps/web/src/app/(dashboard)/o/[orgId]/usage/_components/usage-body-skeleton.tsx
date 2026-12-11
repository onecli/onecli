import { Skeleton } from "@onecli/ui/components/skeleton";

/**
 * Usage's counts while they load, shaped like `UsageBody`: the three
 * tiles, the chart a day, and the "By" cards in their two columns. The
 * page's loading screen and the page's own first read draw this one, so
 * nothing moves between them. Hidden from a screen reader: the caller says
 * it is loading.
 */
export const UsageBodySkeleton = () => (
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
);
