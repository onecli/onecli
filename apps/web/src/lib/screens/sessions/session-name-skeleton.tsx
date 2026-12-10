import { Skeleton } from "@onecli/ui/components/skeleton";

/** `SessionName` while it loads: the tile (from a tablet up), the name and
 *  the line under it. */
export const SessionNameSkeleton = () => (
  <div className="flex items-center gap-3">
    <Skeleton className="hidden size-8 shrink-0 rounded-none sm:block" />
    <div className="flex flex-col gap-1.5">
      <Skeleton className="h-4 w-36" />
      <Skeleton className="h-3 w-20" />
    </div>
  </div>
);
