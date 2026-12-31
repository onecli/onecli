import { Skeleton } from "@onecli/ui/components/skeleton";

/** `SessionName` while it loads: the tile (from a tablet up), the name's
 *  line over the line under it, each the height of its text, so the row
 *  does not move when the session lands. */
export const SessionNameSkeleton = () => (
  <div className="flex items-center gap-3">
    <Skeleton className="hidden size-8 shrink-0 rounded-none sm:block" />
    <div className="flex flex-col gap-0.5">
      <div className="flex h-5 items-center">
        <Skeleton className="h-4 w-36" />
      </div>
      <div className="flex h-4 items-center">
        <Skeleton className="h-3 w-20" />
      </div>
    </div>
  </div>
);
