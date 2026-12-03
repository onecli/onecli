"use client";

import { useOverviewCounts } from "@/hooks/use-overview-counts";
import { useUsage } from "@/hooks/use-v2-activity";
import type { Usage } from "@/lib/api/v2-usage";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { formatCount } from "./format-count";
import { OVERVIEW_DAYS } from "./overview-requests";
import { StatTile } from "./stat-tile";
import { TileSkeleton } from "./tile-skeleton";
import { TotalsStrip } from "./totals-strip";

/** The labels of the three cells `/v2/counts` fills, in the strip's order. */
const COUNT_LABELS = ["Agents", "Items protected", "Vaults"] as const;

const today = (usage: Usage) => usage.byDay.at(-1);

/**
 * The Overview's totals, as one strip: Requests today, Agents, Items
 * protected, Vaults, with a hairline between cells. Four across; two by
 * two on a narrow screen, where the second row gets a hairline above.
 *
 * Requests today reads the same `/v2/usage` answer as the chart (one
 * request, shared by its query key). The other three read `/v2/counts`.
 * Each half loads and fails on its own: a failed usage read is told and
 * retried in the chart, a failed counts read under the strip.
 */
export const OverviewTiles = () => {
  const usage = useUsage(OVERVIEW_DAYS);
  const counts = useOverviewCounts();
  const day = usage.data ? today(usage.data) : undefined;

  return (
    <div className="flex flex-col gap-3">
      <TotalsStrip>
        {usage.isError ? (
          // The chart says why, with its own Try again.
          <StatTile label="Requests today" value="?" detail="Could not load" />
        ) : day === undefined ? (
          <TileSkeleton label="Requests today" />
        ) : (
          <StatTile label="Requests today" value={formatCount(day.count)} />
        )}
        {counts.data ? (
          <>
            <StatTile label="Agents" value={formatCount(counts.data.agents)} />
            <StatTile
              label="Items protected"
              value={formatCount(counts.data.items)}
            />
            <StatTile label="Vaults" value={formatCount(counts.data.vaults)} />
          </>
        ) : counts.isError ? (
          // Under the strip, the error says why, with Try again. The strip
          // keeps its four cells.
          COUNT_LABELS.map((label) => (
            <StatTile
              key={label}
              label={label}
              value="?"
              detail="Could not load"
            />
          ))
        ) : (
          COUNT_LABELS.map((label) => (
            <TileSkeleton key={label} label={label} />
          ))
        )}
      </TotalsStrip>
      {counts.isError ? (
        <ScreenError
          title="Could not load the totals"
          requestId={requestIdOf(counts.error)}
          onRetry={() => void counts.refetch()}
          retrying={counts.isFetching}
        />
      ) : null}
    </div>
  );
};
