"use client";

import { useSearchParams } from "next/navigation";
import { PageHeader } from "@dashboard/page-header";
import { TabsActionRow } from "@/lib/components/tabs-action";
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
 * Vault filter keeps it to one. The search stands beside Summary |
 * Activity and the filters at the end of that line, and they and the page
 * are in the URL.
 * A session's name opens its panel over the log, as on Summary.
 */
export const UsageActivityScreen = ({ orgId }: UsageActivityScreenProps) => {
  const params = useSearchParams();
  const panel = useSessionPanel();
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Usage" />
      <div className="flex flex-col gap-4">
        <TabsActionRow
          tabs={<UsageNav orgId={orgId} current="activity" filters={params} />}
        >
          <ActivityLog orgId={orgId} waiting sessionHref={panel.hrefOf} />
        </TabsActionRow>
      </div>
      <SessionPanel orgId={orgId} />
    </div>
  );
};
