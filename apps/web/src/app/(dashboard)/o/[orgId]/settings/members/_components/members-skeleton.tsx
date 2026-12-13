import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";

/**
 * Settings > Team while the page loads, shaped like it: the title with
 * Invite, then the people's card.
 */
export const MembersSkeleton = () => (
  <ScreenSkeleton label="Loading members">
    <div aria-hidden="true" className="flex items-center justify-between gap-4">
      <Skeleton className="h-7 w-24" />
      <Skeleton className="h-9 w-24 rounded-md" />
    </div>
    <div
      aria-hidden="true"
      className="bg-card divide-y overflow-hidden rounded-lg border"
    >
      <div className="flex h-10 items-center gap-4 px-3.5">
        <Skeleton className="h-3 w-12" />
        <Skeleton className="hidden h-3 w-12 sm:block" />
        <Skeleton className="ml-auto h-3 w-10" />
      </div>
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex h-13 items-center gap-4 px-3.5">
          <Skeleton className="size-7 shrink-0 rounded-full" />
          <Skeleton className="h-4 w-32" />
          <Skeleton className="hidden h-4 w-44 sm:block" />
          <Skeleton className="ml-auto h-6 w-16 rounded-none" />
        </div>
      ))}
    </div>
  </ScreenSkeleton>
);
