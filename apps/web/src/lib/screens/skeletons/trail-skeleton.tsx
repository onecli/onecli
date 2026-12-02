import { Skeleton } from "@onecli/ui/components/skeleton";

/**
 * A screen's trail ("Vaults > name") while it loads: two short steps,
 * the height of `ScreenTrail`'s line.
 */
export const TrailSkeleton = () => (
  <div aria-hidden="true" className="flex h-5 items-center gap-2">
    <Skeleton className="h-4 w-14" />
    <Skeleton className="h-3 w-2" />
    <Skeleton className="h-4 w-24" />
  </div>
);
