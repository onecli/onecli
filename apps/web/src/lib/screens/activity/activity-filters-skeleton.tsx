import { Skeleton } from "@onecli/ui/components/skeleton";

export interface ActivityFiltersSkeletonProps {
  /** The log is over every vault: it has a Vault filter. */
  vaultFilter?: boolean;
}

/** The log's filters while it loads, each the width of its select. */
export const ActivityFiltersSkeleton = ({
  vaultFilter = false,
}: ActivityFiltersSkeletonProps) => (
  <div className="flex flex-wrap items-center gap-2">
    {vaultFilter ? <Skeleton className="h-8 w-40" /> : null}
    <Skeleton className="h-8 w-44" />
    <Skeleton className="h-8 w-40" />
  </div>
);
