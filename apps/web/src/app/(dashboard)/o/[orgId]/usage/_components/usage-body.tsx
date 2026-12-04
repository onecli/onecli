"use client";

import type { Named, Usage } from "@/lib/api/v2-usage";
import { agentWords, resultWords } from "@/lib/screens/activity/activity-words";
import {
  activityHref,
  usageSpan,
  vaultActivityHref,
  type ActivityLinkFilters,
} from "@/lib/screens/activity/log-href";
import {
  CountList,
  nameOf,
  type CountTone,
} from "@/lib/screens/usage/count-list";
import { UsageChart } from "./usage-chart";
import { UsageTiles, type UsageScope } from "./usage-tiles";

export interface UsageBodyProps {
  orgId: string;
  usage: Usage;
  /** The vault and agent the counts are narrowed to (the page's filters). */
  scope: UsageScope;
  /** The counts are the last filter's, and new ones are loading. */
  stale: boolean;
  vaults: Named[] | undefined;
}

type Result = Usage["byResult"][number]["result"];

interface Place {
  rank: number;
  tone: CountTone;
}

/** The mock's order and colour for a result: allowed, asked, blocked. */
const placeOf = (result: Result): Place => {
  switch (result) {
    case "allowed":
      return { rank: 0, tone: "allow" };
    case "approval":
      return { rank: 1, tone: "ask" };
    case "rate_limited":
      return { rank: 2, tone: "ask" };
    case "blocked":
      return { rank: 3, tone: "block" };
    default:
      return { rank: 4, tone: "muted" };
  }
};

/** The mock's words: "Asked first" for an approval. */
const resultLabel = (result: Result): string =>
  result === "approval" ? "Asked first" : resultWords(result);

/** The tiles, the chart a day and the three "By" cards. Every count opens
 *  the log over what it counted: the same days, vault and agent. */
export const UsageBody = ({
  orgId,
  usage,
  scope,
  stale,
  vaults,
}: UsageBodyProps) => {
  const span = usageSpan(usage.byDay);
  const log = (filters: ActivityLinkFilters) =>
    activityHref(orgId, { ...scope, ...span, ...filters });
  return (
    <div className="flex flex-col gap-4" aria-busy={stale}>
      <UsageTiles usage={usage} orgId={orgId} scope={scope} />
      <section className="bg-card flex flex-col gap-4 rounded-lg border p-4">
        <h2 className="text-sm font-medium">Requests per day</h2>
        {usage.total === 0 ? (
          <p className="text-muted-foreground py-12 text-center text-sm">
            No requests in the last {usage.days} days.
          </p>
        ) : (
          <UsageChart
            byDay={usage.byDay}
            dayHref={(date) => log({ days: { first: date } })}
          />
        )}
      </section>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <CountList
          title="By vault"
          total={usage.total}
          empty="No vault has had a request."
          rows={usage.byVault.map(({ vaultId, count }) => ({
            key: vaultId,
            label: nameOf(vaults, vaultId),
            count,
            // The count is narrowed to the page's agent too: so is its log.
            href: vaultActivityHref(orgId, vaultId, {
              ...span,
              agent: scope.agent,
            }),
          }))}
        />
        <CountList
          title="By agent"
          total={usage.total}
          empty="No agent has made a request."
          rows={usage.byAgent.map(({ agentId, agentName, count }) => ({
            key: agentId,
            // The Activity log's words, and quieter, as there.
            label: agentWords({ agentId, agentName }),
            quiet: agentName === null,
            count,
            href: log({ agent: agentId }),
          }))}
        />
        <CountList
          title="By result"
          total={usage.total}
          ordered
          empty="No request has a result yet."
          rows={[...usage.byResult]
            .sort((a, b) => placeOf(a.result).rank - placeOf(b.result).rank)
            .map(({ result, count }) => ({
              key: result ?? "none",
              label: resultLabel(result),
              count,
              tone: placeOf(result).tone,
              href: result ? log({ result }) : undefined,
            }))}
        />
      </div>
    </div>
  );
};
