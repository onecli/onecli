"use client";

import { useSearchParams } from "next/navigation";
import { ActivityLog } from "@/lib/screens/activity/activity-log";
import { UsageNav } from "@/lib/screens/usage/usage-nav";

export interface ActivityScreenProps {
  orgId: string;
}

/**
 * Usage's Activity tab, as the mock draws it: the Dashboard | Activity
 * links on the left of the filters, the requests waiting on the person,
 * then the log.
 */
export const ActivityScreen = ({ orgId }: ActivityScreenProps) => {
  const params = useSearchParams();
  return (
    <ActivityLog
      orgId={orgId}
      waiting
      lead={<UsageNav orgId={orgId} current="activity" filters={params} />}
    />
  );
};
