"use client";

import { useState } from "react";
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
  useSessionNames,
  useVaultNames,
} from "@/hooks/use-v2-activity";
import { ACTIVITY_PAGE_SIZE, ACTIVITY_RESULTS } from "@/lib/api/v2-activity";
import { ListPager } from "@/lib/screens/list-pager";
import {
  FIRST_PAGE_TRAIL,
  pagePlace,
  pageRange,
  trailAfterNext,
  type PageTrail,
} from "@/lib/screens/page-trail";
import { isDeadCursor, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { pushUrl } from "@/lib/shallow-url";
import { ActivityFilters, type ActivityFiltersValue } from "./activity-filters";
import { ActivityTable } from "./activity-table";
import { fromOf, rangeLabel, timeSpanFrom } from "./activity-words";
import {
  logHref,
  logParam,
  type LogChanges,
  type UsageChanges,
} from "./log-href";
import { WaitingBox } from "./waiting-box";

export interface ActivityLogProps {
  orgId: string;
  /** Set where every row is one vault's (a session's panel): the log has
   *  no Vault filter then. Left out: the log is over every vault the
   *  person can use, with a Vault filter kept in `?vault=`, each row
   *  names its vault, and so do a request's details. */
  vaultId?: string;
  /** Set on a session's Activity tab: every row is this session's, and the
   *  Session filter and column are not shown. */
  fixedSession?: string;
  /** Show the "waiting on you" box above the log (a vault's Activity tab;
   *  the box keeps to that vault), so a request waiting there can be
   *  decided where it shows. */
  waiting?: boolean;
  /** Set where the log is drawn over another list (a session's panel
   *  over the sessions): its filters and page go in the URL under this
   *  prefix, apart from that list's. */
  paramPrefix?: string;
  /** A narrow place: the table drops Provider and Latency. A row's
   *  details still show both. */
  compact?: boolean;
  /** Given where the page opens a session's panel over itself (Usage):
   *  a session's name moves the address in place, to this. */
  sessionHref?: (sessionId: string) => string;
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
  vaultId,
  fixedSession,
  waiting = false,
  paramPrefix = "",
  compact = false,
  sessionHref,
}: ActivityLogProps) => {
  const pathname = usePathname();
  const all = useSearchParams();
  const params = {
    get: (key: string) => all.get(logParam(key, paramPrefix)),
  };

  const everyVault = vaultId === undefined;
  const vault = vaultId ?? (params.get("vault") || null);
  // Read only where the log has a Vault filter.
  const vaults = useVaultNames(everyVault);
  const filters: ActivityFiltersValue = {
    vault,
    session: fixedSession ?? (params.get("session") || null),
    result: resultFrom(params.get("result")),
    time: timeSpanFrom(params.get("time")),
  };
  const from = filters.time === "any" ? null : params.get("from") || null;
  // Only a range of days has an end: a relative span runs to now.
  const to = filters.time === "range" ? params.get("to") || null : null;
  const cursor = params.get("cursor") || null;

  const log = useActivity(
    {
      vault,
      session: filters.session,
      result: filters.result,
      from,
      to,
    },
    cursor,
  );
  // With a vault picked, the Session filter lists that vault's own.
  const sessions = useSessionNames(vault ?? undefined);

  // The cursors walked through in this visit, for this one list.
  const listKey = JSON.stringify({ ...filters, from, to });
  const [walked, setWalked] = useState<{ listKey: string; trail: PageTrail }>({
    listKey,
    trail: FIRST_PAGE_TRAIL,
  });
  const trail = walked.listKey === listKey ? walked.trail : FIRST_PAGE_TRAIL;
  const place = pagePlace(trail, cursor);

  const href = (changes: LogChanges & UsageChanges) =>
    logHref(pathname, all, changes, paramPrefix);
  const firstHref = href({ cursor: null });

  const change = (next: Partial<ActivityFiltersValue>) => {
    const changes: LogChanges & UsageChanges = {};
    // A session is one vault's. Picking a vault drops a picked session in
    // the same move: it may be another vault's, and would then match
    // nothing.
    if ("vault" in next) {
      changes.vault = next.vault;
      changes.session = null;
    }
    if ("session" in next) changes.session = next.session;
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
    (everyVault && vault !== null) ||
    (fixedSession === undefined && filters.session !== null) ||
    filters.result !== null ||
    from !== null;
  // A cursor the API no longer takes (400) is a dead link, not a failure.
  const deadLink = isDeadCursor(cursor, log.error);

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
          showSession={fixedSession === undefined}
          compact={compact}
          vaults={everyVault && vault === null ? vaults.data : undefined}
          showVault={everyVault}
          sessionHref={sessionHref}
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
        <ActivityFilters
          value={filters}
          rangeLabel={rangeLabel(from, to)}
          onChange={change}
          vaults={everyVault ? (vaults.data ?? []) : null}
          sessions={fixedSession === undefined ? (sessions.data ?? []) : null}
        />
      </div>
      {waiting ? <WaitingBox vault={vault} session={filters.session} /> : null}
      {body()}
    </div>
  );
};
