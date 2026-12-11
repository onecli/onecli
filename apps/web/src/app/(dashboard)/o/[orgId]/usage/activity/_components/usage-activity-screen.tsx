"use client";

import { useSearchParams } from "next/navigation";
import { PageHeader } from "@dashboard/page-header";
import { ActivityLog } from "@/lib/screens/activity/activity-log";
import { SessionPanel } from "@/lib/screens/sessions/session-panel";
import { useSessionPanel } from "@/lib/screens/sessions/session-panel-place";
import { UsageNav } from "@/lib/screens/usage/usage-nav";

export interface UsageActivityScreenProps {
  orgId: string;
}

/**
 * Usage's Activity tab: the requests waiting on the person, then the log
 * of every request agents made, over every vault the person can use. Its
 * Vault filter keeps it to one. The filters and the page are in the URL.
 * A session's name opens its panel over the log, as on Summary.
 */
export const UsageActivityScreen = ({ orgId }: UsageActivityScreenProps) => {
  const params = useSearchParams();
  const panel = useSessionPanel();
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Usage" />
      <UsageNav orgId={orgId} current="activity" filters={params} />
      <div className="-mt-2">
        <ActivityLog orgId={orgId} waiting sessionHref={panel.hrefOf} />
      </div>
      <SessionPanel orgId={orgId} />
    </div>
  );
};
