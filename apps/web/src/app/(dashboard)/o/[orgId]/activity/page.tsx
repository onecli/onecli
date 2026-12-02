import { Suspense } from "react";
import type { Metadata } from "next";
import { PageHeader } from "@dashboard/page-header";
import { ActivityLogSkeleton } from "./_components/activity-log-skeleton";
import { ActivityScreen } from "./_components/activity-screen";

export const metadata: Metadata = { title: "Activity" };

interface Props {
  params: Promise<{ orgId: string }>;
}

/** Usage's second tab: one "Usage" title over Dashboard and Activity. */
export default async function ActivityPage({ params }: Props) {
  const { orgId } = await params;
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Usage" />
      {/* The log reads its filters and its page in the browser. The same
          pull-up as the Usage page, so Dashboard | Activity sits still. */}
      <Suspense
        fallback={
          <div className="-mt-2">
            <ActivityLogSkeleton />
          </div>
        }
      >
        <div className="-mt-2">
          <ActivityScreen orgId={orgId} />
        </div>
      </Suspense>
    </div>
  );
}
