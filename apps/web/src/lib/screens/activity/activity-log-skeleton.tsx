import {
  ActivityFiltersSkeleton,
  type ActivityFiltersSkeletonProps,
} from "./activity-filters-skeleton";
import { ActivitySearchSkeleton } from "./activity-search-skeleton";
import { ActivityTableSkeleton } from "./activity-table-skeleton";

export interface ActivityLogSkeletonProps extends ActivityFiltersSkeletonProps {
  /** False where the page draws the search and the filters itself, on
   *  its tabs' line (`ActivitySearchSkeleton`, `ActivityFiltersSkeleton`). */
  controls?: boolean;
  /** False where every row is one session's (its panel): no Session
   *  column. */
  showSession?: boolean;
  /** As the log draws it in a narrow place (`compact`). */
  compact?: boolean;
}

/**
 * The request log while it loads, shaped like `ActivityLog`: its search
 * and its filters on one line, over the table's skeleton. Hidden from a
 * screen reader: the caller says it is loading.
 */
export const ActivityLogSkeleton = ({
  vaultFilter = false,
  controls = true,
  showSession = true,
  compact = false,
}: ActivityLogSkeletonProps) => (
  <div aria-hidden="true" className="flex flex-col gap-4">
    {controls ? (
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 basis-48">
          <ActivitySearchSkeleton />
        </div>
        <ActivityFiltersSkeleton vaultFilter={vaultFilter} />
      </div>
    ) : null}
    {/* A log with a Vault filter is over several vaults. */}
    <ActivityTableSkeleton
      showSession={showSession}
      compact={compact}
      vaultNames={vaultFilter}
    />
  </div>
);
