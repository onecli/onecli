import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TrailSkeleton } from "@/lib/screens/skeletons/trail-skeleton";

/**
 * One shared service while its page loads, in the page's own shape: the
 * trail, the service's mark and name, then its two boxes (what agents
 * may do with it, and the vaults that may use it).
 */
export default function SharedServiceLoading() {
  return (
    <ScreenSkeleton label="Loading shared service">
      <TrailSkeleton />
      <div className="flex items-center gap-3">
        <Skeleton className="size-10 rounded-none" />
        <Skeleton className="h-7 w-56" />
      </div>
      <Skeleton className="h-40 w-full rounded-none" />
      <Skeleton className="h-40 w-full rounded-none" />
    </ScreenSkeleton>
  );
}
