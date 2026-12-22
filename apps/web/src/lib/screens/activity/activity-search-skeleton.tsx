import { Skeleton } from "@onecli/ui/components/skeleton";

/** The log's search while it loads: as the field, it takes the room up to
 *  the filters, from the width a list's search has. */
export const ActivitySearchSkeleton = () => (
  <Skeleton className="h-8 w-full sm:grow sm:basis-72" />
);
