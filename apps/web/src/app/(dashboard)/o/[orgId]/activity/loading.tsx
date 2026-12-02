import { PageHeader } from "@dashboard/page-header";
import { ActivityLogSkeleton } from "./_components/activity-log-skeleton";

/** Usage > Activity while the page loads: the page's own title above the
 *  log's skeleton, as the page draws them. */
export default function ActivityLoading() {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Usage" />
      <div className="-mt-2">
        <ActivityLogSkeleton />
      </div>
    </div>
  );
}
