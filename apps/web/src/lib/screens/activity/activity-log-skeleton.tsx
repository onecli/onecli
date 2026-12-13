import { Skeleton } from "@onecli/ui/components/skeleton";
import { ActivityTableSkeleton } from "./activity-table-skeleton";

export interface ActivityLogSkeletonProps {
  /** The log is over every vault: it has a Vault filter. */
  vaultFilter?: boolean;
  /** False where every row is one session's (its panel): no Session
   *  filter and no Session column. */
  showSession?: boolean;
  /** As the log draws it in a narrow place (`compact`). */
  compact?: boolean;
}

/**
 * The request log while it loads, shaped like `ActivityLog`: its filters,
 * each the width of its select, over the table's skeleton. Hidden from a
 * screen reader: the caller says it is loading.
 */
export const ActivityLogSkeleton = ({
  vaultFilter = false,
  showSession = true,
  compact = false,
}: ActivityLogSkeletonProps) => (
  <div aria-hidden="true" className="flex flex-col gap-4">
    <div className="flex flex-wrap items-center gap-2">
      {vaultFilter ? <Skeleton className="h-9 w-40" /> : null}
      {showSession ? <Skeleton className="h-9 w-44" /> : null}
      <Skeleton className="h-9 w-44" />
      <Skeleton className="h-9 w-40" />
    </div>
    <ActivityTableSkeleton showSession={showSession} compact={compact} />
  </div>
);
