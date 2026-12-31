import { Skeleton } from "@onecli/ui/components/skeleton";

export interface TeamRowsSkeletonProps {
  /** What a screen reader hears while the rows load. Left out inside a
   *  page skeleton, which says it. */
  label?: string;
  rows?: number;
}

/**
 * A Team table while it loads: the bordered card and rows shaped like the
 * Members and Pending tables (initials, name, email, role, row menu), so
 * the page does not jump when the list arrives.
 */
export const TeamRowsSkeleton = ({
  label,
  rows = 3,
}: TeamRowsSkeletonProps) => (
  <div
    role={label ? "status" : undefined}
    aria-label={label}
    className="bg-card divide-y overflow-hidden rounded-lg border"
  >
    <div className="flex h-10 items-center gap-4 px-3.5">
      <Skeleton className="h-3 w-12" />
      <Skeleton className="hidden h-3 w-12 sm:block" />
      <Skeleton className="ml-auto h-3 w-10" />
    </div>
    {Array.from({ length: rows }, (_, i) => (
      <div key={i} className="flex h-13 items-center gap-4 px-3.5">
        <Skeleton className="size-7 shrink-0 rounded-full" />
        <Skeleton className="h-4 w-32" />
        <Skeleton className="hidden h-4 w-44 sm:block" />
        <Skeleton className="ml-auto h-8 w-24" />
        <Skeleton className="size-8" />
      </div>
    ))}
  </div>
);
