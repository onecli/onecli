import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";

/**
 * The plan page while it loads: its title, then the cards. Its words
 * depend on the build, so the title is a shape too.
 */
export const PlanSkeleton = () => (
  <ScreenSkeleton label="Loading plan">
    <Skeleton aria-hidden="true" className="h-7 w-40" />
    <div aria-hidden="true" className="flex flex-col gap-4">
      <Skeleton className="h-32 w-full rounded-xl" />
      <div className="grid gap-4 md:grid-cols-3">
        <Skeleton className="h-64 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    </div>
  </ScreenSkeleton>
);
