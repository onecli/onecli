import { Skeleton } from "@onecli/ui/components/skeleton";

/**
 * `ServiceName` while its row loads: the tile (gone on a phone, as there),
 * the name's line over the subtitle's, each the height of its text, so
 * the row does not move when the service lands. Hidden from screen readers:
 * the list says it is loading.
 */
export const ServiceNameSkeleton = () => (
  <div aria-hidden="true" className="flex min-w-0 items-center gap-3">
    <Skeleton className="hidden size-8 shrink-0 sm:block" />
    <div className="flex min-w-0 flex-col gap-0.5">
      <div className="flex h-5 items-center">
        <Skeleton className="h-4 w-36 max-w-full" />
      </div>
      <div className="flex h-4 items-center">
        <Skeleton className="h-3 w-16" />
      </div>
    </div>
  </div>
);
