import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TrailSkeleton } from "@/lib/screens/skeletons/trail-skeleton";

const FACT_ROWS = [0, 1, 2, 3];
const AGENT_ROWS = [0, 1];

/**
 * A service while it loads, shaped like `ServiceScreen`: the trail, the tile
 * and name with the ⋯ menu and Manage, the facts list, and the agents
 * that use it.
 */
export const ServiceScreenSkeleton = () => (
  <ScreenSkeleton label="Loading service">
    <div className="flex flex-col gap-2">
      <TrailSkeleton />
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="flex min-w-0 items-center gap-3">
          <Skeleton className="size-10 shrink-0 rounded-lg" />
          <Skeleton className="h-6 w-48 max-w-full" />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Skeleton className="size-8 rounded-md" />
          <Skeleton className="h-9 w-24 rounded-md" />
        </div>
      </div>
    </div>
    <div className="divide-border-soft border-border-soft w-full max-w-2xl divide-y border-y">
      {FACT_ROWS.map((row) => (
        <div
          key={row}
          className="grid gap-1 py-3 sm:grid-cols-[8rem_1fr] sm:items-center sm:gap-4"
        >
          <Skeleton className="h-4 w-16" />
          <Skeleton className="h-4 w-48 max-w-full" />
        </div>
      ))}
    </div>
    <div className="flex w-full max-w-2xl flex-col gap-2">
      <Skeleton className="h-4 w-28" />
      <div className="bg-card divide-y overflow-hidden rounded-lg border">
        <div className="flex h-10 items-center px-3">
          <Skeleton className="h-3 w-16" />
        </div>
        {AGENT_ROWS.map((row) => (
          <div key={row} className="flex h-12 items-center gap-2.5 px-3">
            <Skeleton className="size-7 shrink-0 rounded-md" />
            <Skeleton className="h-4 w-36" />
            <Skeleton className="ml-auto h-4 w-20" />
          </div>
        ))}
      </div>
    </div>
  </ScreenSkeleton>
);
