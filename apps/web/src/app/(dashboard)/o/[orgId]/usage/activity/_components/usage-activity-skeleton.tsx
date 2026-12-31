import { PageHeader } from "@dashboard/page-header";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import { TabsActionRowSkeleton } from "@/lib/components/tabs-action-row-skeleton";
import { ActivityFiltersSkeleton } from "@/lib/screens/activity/activity-filters-skeleton";
import { ActivityLogSkeleton } from "@/lib/screens/activity/activity-log-skeleton";
import { ActivitySearchSkeleton } from "@/lib/screens/activity/activity-search-skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { USAGE_PAGE_LABELS } from "@/lib/screens/usage/usage-pages";

/** Usage's Activity tab while it loads, shaped like `UsageActivityScreen`:
 *  the title, then one line with the Summary | Activity bar (Activity
 *  marked), the log's search and its filters (Vault first), then its
 *  rows. */
export const UsageActivitySkeleton = () => (
  <ScreenSkeleton label="Loading activity">
    <PageHeader title="Usage" />
    <div className="flex flex-col gap-4">
      <TabsActionRowSkeleton
        tabs={
          <SlidingBarSkeleton
            labels={USAGE_PAGE_LABELS}
            current={1}
            className="w-full"
          />
        }
        beside={<ActivitySearchSkeleton />}
      >
        <ActivityFiltersSkeleton vaultFilter />
      </TabsActionRowSkeleton>
      <ActivityLogSkeleton controls={false} vaultFilter />
    </div>
  </ScreenSkeleton>
);
