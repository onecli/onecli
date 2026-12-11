import { PageHeader } from "@dashboard/page-header";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import { ActivityLogSkeleton } from "@/lib/screens/activity/activity-log-skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { USAGE_PAGE_LABELS } from "@/lib/screens/usage/usage-pages";

/** Usage's Activity tab while it loads, shaped like `UsageActivityScreen`:
 *  the title, the Summary | Activity bar with Activity marked, then the
 *  log's filters (Vault first) over its rows. */
export const UsageActivitySkeleton = () => (
  <ScreenSkeleton label="Loading activity">
    <PageHeader title="Usage" />
    <SlidingBarSkeleton labels={USAGE_PAGE_LABELS} current={1} />
    <div className="-mt-2">
      <ActivityLogSkeleton vaultFilter />
    </div>
  </ScreenSkeleton>
);
