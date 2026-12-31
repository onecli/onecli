import { Skeleton } from "@onecli/ui/components/skeleton";

/**
 * One row of the bell's list while it is read, in the card's own shape
 * (`WaitingRequestCard`): the app's mark, what the request does and the
 * time left, what it makes, who asks, then See details and the answers.
 * Each bar keeps its line's height, so nothing moves when the rows land.
 */
export const WaitingRequestSkeleton = () => (
  <li
    aria-hidden="true"
    className="grid grid-cols-[2rem_minmax(0,1fr)] gap-x-3 px-4 py-3.5"
  >
    <Skeleton className="size-8" />
    <div className="min-w-0">
      <div className="flex items-center justify-between gap-3">
        <Skeleton className="my-0.5 h-4 w-32" />
        <Skeleton className="h-3 w-14" />
      </div>
      <Skeleton className="mt-1 mb-0.5 h-4 w-4/5" />
      <Skeleton className="mt-1.5 mb-0.5 h-3 w-28" />
      <div className="mt-2.5 flex items-center justify-end gap-2">
        <Skeleton className="mr-auto h-4 w-18" />
        <Skeleton className="h-7 w-14 pointer-coarse:h-11" />
        <Skeleton className="h-7 w-24 pointer-coarse:h-11 pointer-coarse:w-29" />
      </div>
    </div>
  </li>
);
