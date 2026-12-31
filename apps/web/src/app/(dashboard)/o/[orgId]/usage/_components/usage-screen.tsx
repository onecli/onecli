"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { PageHeader } from "@dashboard/page-header";
import { useUsage, useVaultNames } from "@/hooks/use-v2-activity";
import { logHref, type UsageChanges } from "@/lib/screens/activity/log-href";
import { TabsAction, TabsActionRow } from "@/lib/components/tabs-action";
import { NamedFilter } from "@/lib/screens/activity/named-filter";
import { failedToShow, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { SessionPanel } from "@/lib/screens/sessions/session-panel";
import { useSessionPanel } from "@/lib/screens/sessions/session-panel-place";
import { UsageNav } from "@/lib/screens/usage/usage-nav";
import { pushUrl } from "@/lib/shallow-url";
import { UsageBody } from "./usage-body";
import { UsageBodySkeleton } from "./usage-body-skeleton";
import { usageDaysFrom, usageDaysParam } from "./usage-days";
import { UsageTimeFilter } from "./usage-time-filter";

export interface UsageScreenProps {
  orgId: string;
}

/**
 * Usage: the requests agent sessions made over the last 30 days, or a
 * shorter span. Filters Vault and Time (in the URL, on the Summary |
 * Activity line), tiles, a chart a day, and the counts by vault, session
 * and result. A session opens in its panel over the page. Counts only.
 * `extra` is typed and not drawn: it is empty in both editions for now.
 */
export const UsageScreen = ({ orgId }: UsageScreenProps) => {
  const pathname = usePathname();
  const params = useSearchParams();
  const panel = useSessionPanel();
  const vault = params.get("vault") || null;
  const days = usageDaysFrom(params.get("days"));

  const usage = useUsage(days, { vault });
  const vaults = useVaultNames();

  // In place: the counts are read in the browser, so a pick starts the new
  // read at once (the last counts stay on screen until it lands).
  const pick = (changes: UsageChanges) =>
    pushUrl(logHref(pathname, params, changes));

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Usage" />
      <div className="flex flex-col gap-4">
        <TabsActionRow
          tabs={<UsageNav orgId={orgId} current="summary" filters={params} />}
        >
          <TabsAction>
            <div
              className="flex flex-wrap items-center gap-2"
              role="group"
              aria-label="Filters"
            >
              <NamedFilter
                label="Vault"
                allLabel="All vaults"
                className="w-40"
                items={vaults.data ?? []}
                value={vault}
                onChange={(next) => pick({ vault: next })}
              />
              <UsageTimeFilter
                value={days}
                onChange={(next) => pick({ days: usageDaysParam(next) })}
              />
            </div>
          </TabsAction>
          {failedToShow(usage) ? (
            <ScreenError
              title="Could not load usage"
              requestId={requestIdOf(usage.error)}
              onRetry={() => void usage.refetch()}
              retrying={usage.isFetching}
            />
          ) : usage.data === undefined ? (
            <div aria-busy="true">
              <UsageBodySkeleton />
              <span className="sr-only">Loading usage</span>
            </div>
          ) : (
            <UsageBody
              orgId={orgId}
              usage={usage.data}
              scope={{ vault }}
              stale={usage.isPlaceholderData}
              vaults={vaults.data}
              sessionHref={panel.hrefOf}
            />
          )}
        </TabsActionRow>
      </div>
      <SessionPanel orgId={orgId} />
    </div>
  );
};
