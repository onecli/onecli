import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import { TabsActionRowSkeleton } from "@/lib/components/tabs-action-row-skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { USAGE_PAGE_LABELS } from "@/lib/screens/usage/usage-pages";
import { UsageBodySkeleton } from "./usage-body-skeleton";

/**
 * Usage while the page loads, shaped like `UsageScreen`: the title, the
 * Summary | Activity bar with the Vault and Time filters at the end of
 * its line, then
 * the tiles, the chart and the breakdowns.
 */
export const UsageScreenSkeleton = () => (
  <ScreenSkeleton label="Loading usage">
    <PageHeader title="Usage" />
    <div className="flex flex-col gap-4">
      <TabsActionRowSkeleton
        tabs={
          <SlidingBarSkeleton
            labels={USAGE_PAGE_LABELS}
            current={0}
            className="w-full"
          />
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <Skeleton className="h-8 w-40" />
          <Skeleton className="h-8 w-40" />
        </div>
      </TabsActionRowSkeleton>
      <UsageBodySkeleton />
    </div>
  </ScreenSkeleton>
);
