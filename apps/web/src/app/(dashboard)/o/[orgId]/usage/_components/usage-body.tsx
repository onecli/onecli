"use client";

import type { Named, Usage } from "@/lib/api/v2-usage";
import {
  repeatedNames,
  resultWords,
  sessionWords,
  shortId,
} from "@/lib/screens/activity/activity-words";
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
  /** The vault the counts are narrowed to (the page's Vault filter). */
  scope: UsageScope;
  /** The counts are the last filter's, and new ones are loading. */
  stale: boolean;
  vaults: Named[] | undefined;
  /** This page with a session's panel open over it. */
  sessionHref: (sessionId: string) => string;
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

/** How many rows a list of vaults or sessions shows before "Show all". */
const LIST_ROWS = 10;

/** The mock's words: "Asked first" for an approval. */
const resultLabel = (result: Result): string =>
  result === "approval" ? "Asked first" : resultWords(result);

/** The tiles, the chart a day and the three "By" cards. A count opens
 *  the log over what it counted: the same days, and the page's vault when
 *  one is picked. A session opens in its panel, over this page. */
export const UsageBody = ({
  orgId,
  usage,
  scope,
  stale,
  vaults,
  sessionHref,
}: UsageBodyProps) => {
  const span = usageSpan(usage.byDay);
  const log = (filters: ActivityLinkFilters) =>
    activityHref(orgId, { ...scope, ...span, ...filters });
  // Two vaults, or two sessions, can share a name: those rows show the
  // start of their ids.
  const vaultRows = usage.byVault.map((row) => ({
    ...row,
    label: nameOf(vaults, row.vaultId),
  }));
  const repeatedVaults = repeatedNames(vaultRows.map(({ label }) => label));
  const sessions = usage.bySession.map((row) => ({
    ...row,
    label: sessionWords(row),
  }));
  const repeated = repeatedNames(sessions.map(({ label }) => label));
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
            // The log is every vault's: a day opens it over that day, kept
            // to the page's vault when one is picked.
            dayHref={(date) =>
              activityHref(orgId, { ...scope, days: { first: date } })
            }
          />
        )}
      </section>
      {/* Two columns that end on the same line: By vault over By result
          on the left, By agent session on the right. The shorter side's last
          card grows to the taller side's end. */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-4">
          <CountList
            title="By vault"
            limit={LIST_ROWS}
            total={usage.total}
            empty="No vault has had a request."
            rows={vaultRows.map(({ vaultId, label, count }) => ({
              key: vaultId,
              label,
              detail: repeatedVaults.has(label) ? shortId(vaultId) : undefined,
              count,
              href: vaultActivityHref(orgId, vaultId, span),
            }))}
          />
          <CountList
            title="By result"
            className="flex-1"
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
        <div className="flex min-w-0 flex-col gap-4">
          <CountList
            title="By agent session"
            className="flex-1"
            limit={LIST_ROWS}
            total={usage.total}
            empty="No session has made a request."
            rows={sessions.map(({ sessionId, sessionName, label, count }) => ({
              key: sessionId,
              // The Activity log's words, and quieter, as there.
              label,
              detail: repeated.has(label) ? shortId(sessionId) : undefined,
              quiet: sessionName === null,
              count,
              // A session opens in its panel, over this page. One that is
              // gone has no panel: its requests are in the log.
              href:
                sessionName === null
                  ? log({ session: sessionId })
                  : sessionHref(sessionId),
              inPlace: sessionName !== null,
            }))}
          />
        </div>
      </div>
    </div>
  );
};
