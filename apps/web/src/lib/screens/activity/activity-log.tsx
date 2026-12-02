"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@onecli/ui/components/empty";
import {
  useActivity,
  useAgentNames,
  useVaultNames,
} from "@/hooks/use-v2-activity";
import { ACTIVITY_PAGE_SIZE, ACTIVITY_RESULTS } from "@/lib/api/v2-activity";
import { V2ApiError } from "@/lib/api/v2-client";
import { ListPager } from "@/lib/screens/list-pager";
import {
  FIRST_PAGE_TRAIL,
  pagePlace,
  pageRange,
  trailAfterNext,
  type PageTrail,
} from "@/lib/screens/page-trail";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { pushUrl } from "@/lib/shallow-url";
import { ActivityFilters, type ActivityFiltersValue } from "./activity-filters";
import { ActivityTable } from "./activity-table";
import { fromOf, rangeLabel, timeSpanFrom } from "./activity-words";
import { logHref, type LogChanges } from "./log-href";
import { WaitingBox } from "./waiting-box";

export interface ActivityLogProps {
  orgId: string;
  /** Set on a vault's Activity tab: every row is this vault's, and the
   *  Vault filter and column are not shown. */
  fixedVault?: string;
  /** Set on an agent's Activity tab: every row is this agent's, and the
   *  Agent filter and column are not shown. */
  fixedAgent?: string;
  /** Show the "waiting on you" box above the log: the Activity page, and
   *  a vault's or an agent's Activity tab (the box keeps to that vault or
   *  agent), so a request waiting there can be decided where it shows. */
  waiting?: boolean;
  /** Drawn on the left of the filters row (the Dashboard | Activity nav). */
  lead?: React.ReactNode;
}

const resultFrom = (value: string | null) =>
  ACTIVITY_RESULTS.find((result) => result === value) ?? null;

/**
 * The request log, newest first, a page at a time. Its filters and page
 * are in the URL, so a reload and a shared link show the same rows. The
 * time filter keeps the instant it was picked at (`?from=`), not "now":
 * a link shows the same span to whoever opens it.
 */
export const ActivityLog = ({
  orgId,
  fixedVault,
  fixedAgent,
  waiting = false,
  lead,
}: ActivityLogProps) => {
  const pathname = usePathname();
  const params = useSearchParams();

  const filters: ActivityFiltersValue = {
    vault: fixedVault ?? (params.get("vault") || null),
    agent: fixedAgent ?? (params.get("agent") || null),
    result: resultFrom(params.get("result")),
    time: timeSpanFrom(params.get("time")),
  };
  const from = filters.time === "any" ? null : params.get("from") || null;
  // Only a range of days has an end: a relative span runs to now.
  const to = filters.time === "range" ? params.get("to") || null : null;
  const cursor = params.get("cursor") || null;

  const log = useActivity(
    {
      vault: filters.vault,
      agent: filters.agent,
      result: filters.result,
      from,
      to,
    },
    cursor,
  );
  const vaults = useVaultNames();
  const agents = useAgentNames();
  const vaultNames = useMemo(
    () => new Map((vaults.data ?? []).map(({ id, name }) => [id, name])),
    [vaults.data],
  );

  // The cursors walked through in this visit, for this one list.
  const listKey = JSON.stringify({ ...filters, from, to });
  const [walked, setWalked] = useState<{ listKey: string; trail: PageTrail }>({
    listKey,
    trail: FIRST_PAGE_TRAIL,
  });
  const trail = walked.listKey === listKey ? walked.trail : FIRST_PAGE_TRAIL;
  const place = pagePlace(trail, cursor);

  const href = (changes: LogChanges) => logHref(pathname, params, changes);
  const firstHref = href({ cursor: null });

  const change = (next: Partial<ActivityFiltersValue>) => {
    const changes: LogChanges = {};
    if ("vault" in next) changes.vault = next.vault;
    if ("agent" in next) changes.agent = next.agent;
    if ("result" in next) changes.result = next.result;
    if (next.time !== undefined) {
      changes.time = next.time === "any" ? null : next.time;
      changes.from = fromOf(next.time, Date.now());
      changes.to = null;
    }
    // In place: the log reads its filters in the browser, so the new rows
    // start loading on the pick (the old ones stay, marked busy).
    pushUrl(href(changes));
  };

  const rows = log.data?.data;
  const nextCursor = log.data?.nextCursor ?? null;
  const filtered =
    (fixedVault === undefined && filters.vault !== null) ||
    (fixedAgent === undefined && filters.agent !== null) ||
    filters.result !== null ||
    from !== null;
  // A cursor the API no longer takes (400) is a dead link, not a failure.
  const deadLink =
    cursor !== null &&
    log.error instanceof V2ApiError &&
    log.error.status === 400;

  const body = () => {
    if (log.isError && !deadLink)
      return (
        <ScreenError
          title="Could not load the requests"
          requestId={requestIdOf(log.error)}
          onRetry={() => void log.refetch()}
          retrying={log.isFetching}
        />
      );
    if (deadLink || (rows?.length === 0 && cursor !== null))
      return (
        <Empty className="bg-card rounded-lg border">
          <EmptyHeader>
            <EmptyTitle>Nothing on this page</EmptyTitle>
            <EmptyDescription>
              This link points to a page of the log that is no longer there.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button asChild variant="outline">
              <Link href={firstHref}>Go to the first page</Link>
            </Button>
          </EmptyContent>
        </Empty>
      );
    if (rows?.length === 0)
      return (
        <Empty className="bg-card rounded-lg border">
          <EmptyHeader>
            <EmptyTitle>
              {filtered ? "No requests match" : "No requests yet"}
            </EmptyTitle>
            <EmptyDescription>
              {filtered
                ? "No request matches these filters."
                : "The requests agents make through the gateway will be listed here."}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      );
    return (
      <div className="flex flex-col gap-4">
        <ActivityTable
          orgId={orgId}
          rows={rows}
          stale={log.isPlaceholderData}
          vaultNames={vaultNames}
          showVault={fixedVault === undefined}
          showAgent={fixedAgent === undefined}
        />
        {rows && (cursor !== null || nextCursor !== null) ? (
          <ListPager
            noun="requests"
            range={pageRange(place.page, ACTIVITY_PAGE_SIZE, rows.length)}
            loading={log.isPlaceholderData}
            previousHref={
              place.previous === undefined
                ? null
                : href({ cursor: place.previous })
            }
            firstHref={place.page === null ? firstHref : null}
            nextHref={
              nextCursor && !log.isPlaceholderData
                ? href({ cursor: nextCursor })
                : null
            }
            onNext={() => {
              if (nextCursor)
                setWalked({
                  listKey,
                  trail: trailAfterNext(trail, cursor, nextCursor),
                });
            }}
          />
        ) : null}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        {lead}
        <ActivityFilters
          value={filters}
          rangeLabel={rangeLabel(from, to)}
          onChange={change}
          vaults={fixedVault === undefined ? (vaults.data ?? []) : null}
          agents={fixedAgent === undefined ? (agents.data ?? []) : null}
        />
      </div>
      {waiting ? (
        <WaitingBox vault={filters.vault} agent={filters.agent} />
      ) : null}
      {body()}
    </div>
  );
};
