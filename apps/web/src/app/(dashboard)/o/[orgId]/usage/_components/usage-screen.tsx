"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import {
  useAgentNames,
  useUsage,
  useVaultNames,
} from "@/hooks/use-v2-activity";
import { ALL, withPicked } from "@/lib/screens/activity/activity-filters";
import { logHref } from "@/lib/screens/activity/log-href";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { UsageNav } from "@/lib/screens/usage/usage-nav";
import { pushUrl } from "@/lib/shallow-url";
import { UsageBody } from "./usage-body";

export interface UsageScreenProps {
  orgId: string;
}

/** The span Usage counts over. */
export const USAGE_DAYS = 30;

/**
 * Usage: the requests agents made over the last 30 days. Filters Vault and
 * Agent (in the URL), tiles, a chart a day, and the counts by vault, agent
 * and result. Counts only. `extra` is typed and not drawn: it is empty in
 * both editions for now.
 */
export const UsageScreen = ({ orgId }: UsageScreenProps) => {
  const pathname = usePathname();
  const params = useSearchParams();
  const vault = params.get("vault") || null;
  const agent = params.get("agent") || null;

  const usage = useUsage(USAGE_DAYS, { vault, agent });
  const vaults = useVaultNames();
  const agents = useAgentNames();

  // In place: the counts are read in the browser, so a pick starts the new
  // read at once (the last counts stay on screen until it lands).
  const pick = (key: "vault" | "agent") => (next: string) =>
    pushUrl(logHref(pathname, params, { [key]: next === ALL ? null : next }));

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Usage" />
      <div className="-mt-2 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <UsageNav orgId={orgId} current="usage" filters={params} />
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Filters"
        >
          <Select value={vault ?? ALL} onValueChange={pick("vault")}>
            <SelectTrigger className="w-40" aria-label="Vault">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All vaults</SelectItem>
              {withPicked(vaults.data ?? [], vault).map(({ id, name }) => (
                <SelectItem key={id} value={id}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={agent ?? ALL} onValueChange={pick("agent")}>
            <SelectTrigger className="w-40" aria-label="Agent">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All agents</SelectItem>
              {withPicked(agents.data ?? [], agent).map(({ id, name }) => (
                <SelectItem key={id} value={id}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="text-muted-foreground px-1 text-sm">
            Last {USAGE_DAYS} days
          </span>
        </div>
      </div>
      {usage.isError ? (
        <ScreenError
          title="Could not load usage"
          requestId={requestIdOf(usage.error)}
          onRetry={() => void usage.refetch()}
          retrying={usage.isFetching}
        />
      ) : usage.data === undefined ? (
        <div className="flex flex-col gap-4" aria-busy="true">
          <div className="grid gap-3 sm:grid-cols-3 sm:gap-4">
            <Skeleton className="h-[86px] w-full" />
            <Skeleton className="h-[86px] w-full" />
            <Skeleton className="h-[86px] w-full" />
          </div>
          <Skeleton className="h-72 w-full" />
          <div className="grid gap-4 lg:grid-cols-2">
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
          <span className="sr-only">Loading usage</span>
        </div>
      ) : (
        <UsageBody
          orgId={orgId}
          usage={usage.data}
          scope={{ vault, agent }}
          stale={usage.isPlaceholderData}
          vaults={vaults.data}
          agents={agents.data}
        />
      )}
    </div>
  );
};
