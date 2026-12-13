import { Skeleton } from "@onecli/ui/components/skeleton";

export interface TableSkeletonProps {
  /** How many rows to draw. */
  rows?: number;
}

/**
 * A list's bordered card while its rows load: a header line and rows the
 * height of the screens' tables (services, agents, requests), so the first
 * answer fills the card in place.
 */
export const TableSkeleton = ({ rows = 5 }: TableSkeletonProps) => (
  <div
    aria-hidden="true"
    className="bg-card divide-y overflow-hidden rounded-lg border"
  >
    <div className="flex h-10 items-center gap-4 px-3">
      <Skeleton className="h-3 w-16" />
      <Skeleton className="ml-auto hidden h-3 w-24 md:block" />
      <Skeleton className="h-3 w-20" />
    </div>
    {Array.from({ length: rows }, (_, row) => (
      <div key={row} className="flex h-14 items-center gap-3 px-3">
        <Skeleton className="size-8 shrink-0 rounded-md" />
        <Skeleton className="h-4 w-40 max-w-[40%]" />
        <Skeleton className="ml-auto hidden h-4 w-32 md:block" />
        <Skeleton className="h-6 w-24 rounded-none" />
      </div>
    ))}
  </div>
);
