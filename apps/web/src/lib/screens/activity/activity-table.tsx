"use client";

import { useRef, useState } from "react";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";
import { appById, useApps } from "@/hooks/use-apps";
import { useJustPointedAt } from "@/hooks/use-just-pointed-at";
import { keepRows, useStillRows } from "@/hooks/use-still-rows";
import type { Named } from "@/lib/api/v2-usage";
import type { ActivityRow } from "@/lib/api/v2-activity";
import { giveFocusBack } from "@/lib/focus-back";
import { SessionTile } from "@/lib/screens/sessions/session-tile";
import { ActivityDetailDialog } from "./activity-detail-dialog";
import { ActivitySessionLink } from "./activity-session-link";
import { ActivityTableHeader } from "./activity-table-header";
import { ActivityTableSkeleton } from "./activity-table-skeleton";
import {
  bareHost,
  providerWords,
  RESULT_WORDS,
  requestWords,
  steppedIn,
} from "./activity-words";
import { endpointSizes } from "./endpoint-sizes";
import { MethodBadge } from "./method-badge";
import { MethodWord } from "./method-word";
import { OutcomeBadge } from "./outcome-badge";
import { AnsweredBy } from "./answered-by";
import { ActivityServiceMark } from "./activity-service-mark";
import { StatusCode } from "./status-code";
import { TimeCell } from "./time-cell";

export interface ActivityTableProps {
  orgId: string;
  /** The page's rows. `undefined` while the first answer is on its way. */
  rows: ActivityRow[] | undefined;
  /** Which list the rows are of: its filters and its page. The rows of one
   *  list hold still under the pointer, and another is drawn at once. */
  list: string;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** False on an agent's own tab, where every row is that agent's. */
  showSession?: boolean;
  /** A narrow place: no Method and no Latency column. The method stands
   *  before the path. */
  compact?: boolean;
  /** Given where the rows are of several vaults: each row names its own,
   *  under its session. Empty while the names are on their way. */
  vaults?: Named[];
  /** True where the log is over every vault (Usage's Activity), even
   *  when its Vault filter keeps it to one: a request's details name its
   *  vault. */
  showVault?: boolean;
  /** Given where the page opens a session's panel over itself: a
   *  session's name moves the address in place, to this. */
  sessionHref?: (sessionId: string) => string;
  /** How many rows the loading picture draws: as many as the page lists. */
  loadingRows?: number;
}

const NO_ROWS: ActivityRow[] = [];

/** The button in each row that opens its details. */
const DETAILS_BUTTON = "button[aria-haspopup=dialog]";

/** A click anywhere on a row opens its details, except on one of its own
 *  links or buttons, and except the click that ends a text selection (a
 *  path being copied). */
const opensDetails = (event: React.MouseEvent): boolean =>
  !(event.target instanceof Element && event.target.closest("a,button")) &&
  (window.getSelection()?.isCollapsed ?? true);

/**
 * The request log, as the old one read: Time ("2h ago", the exact time on
 * hover), Session (after the picture of what started it, named on hover),
 * Method (an outlined mono badge), Endpoint (host, then path in mono, after
 * the provider's mark, named on hover), Status (the HTTP number), Result (a
 * badge where the gateway blocked, held or rate limited the request, a held
 * one saying how it ended and who answered it, "Allowed" in quiet words
 * where it let it through) and Latency. A row opens its details: the
 * endpoint is the button, for the keyboard, and a click anywhere else on the
 * row does the same. The route answers no header value and no body, and this
 * draws none.
 *
 * A narrow log (`compact`, a session's panel) has no Method and no Latency
 * column: the method stands before the path, in the same mono line, and
 * the endpoint takes the room.
 */
export const ActivityTable = ({
  orgId,
  rows,
  list,
  stale = false,
  showSession = true,
  compact = false,
  vaults,
  showVault = false,
  sessionHref,
  loadingRows,
}: ActivityTableProps) => {
  const apps = useApps();
  const endpoint = endpointSizes(compact);
  // The request whose details are shown. It stays when they close, so the
  // dialog fades out with its content.
  const [details, setDetails] = useState<{
    row: ActivityRow;
    open: boolean;
  } | null>(null);
  // The row's details button: the keyboard goes back to it on close, even
  // when a click elsewhere on the row (or Safari's click on a button,
  // which does not focus it) opened them.
  const opener = useRef<HTMLElement | null>(null);
  const openDetails = (row: ActivityRow, from: HTMLElement | null) => {
    opener.current = from;
    setDetails({ row, open: true });
  };
  const returnFocus = (event: Event) => giveFocusBack(event, opener.current);
  // The rows wait while the pointer is on its way to one, and while the
  // details are open: closing them then finds their row where it was,
  // instead of scrolling the page to where new requests pushed it.
  const { pointedAt, point, pointerProps } = useJustPointedAt();
  const shown = useStillRows(rows ?? NO_ROWS, {
    list: stale || rows === undefined ? null : list,
    still: pointedAt || details?.open === true,
    keep: keepRows,
  });

  if (rows === undefined)
    return (
      <div aria-busy="true">
        <ActivityTableSkeleton
          showSession={showSession}
          compact={compact}
          vaultNames={vaults !== undefined}
          rows={loadingRows}
        />
        <span className="sr-only">Loading requests</span>
      </div>
    );

  return (
    <div
      className="bg-card overflow-hidden rounded-lg border"
      aria-busy={stale}
    >
      <Table>
        <ActivityTableHeader showSession={showSession} compact={compact} />
        <TableBody {...pointerProps}>
          {shown.map((row) => {
            const host = bareHost(row.host);
            return (
              <TableRow
                key={row.id}
                className="cursor-pointer"
                onClick={(event) => {
                  if (opensDetails(event))
                    openDetails(
                      row,
                      event.currentTarget.querySelector(DETAILS_BUTTON),
                    );
                }}
              >
                <TableCell className="whitespace-nowrap">
                  <TimeCell iso={row.createdAt} />
                </TableCell>
                {showSession ? (
                  <TableCell className="max-w-36 text-sm xl:max-w-44">
                    <div className="flex items-center gap-2">
                      {/* Left out on a phone, as in the sessions list: the
                          name needs the room. The row's details say it. */}
                      <SessionTile
                        startedBy={row.sessionStartedBy}
                        className="hidden size-6 sm:flex"
                      />
                      <div className="min-w-0 flex-1 truncate">
                        <ActivitySessionLink
                          orgId={orgId}
                          row={row}
                          sessionHref={sessionHref}
                        />
                        {vaults ? (
                          // Its line's room is kept without a name, so the
                          // session's does not move when that arrives.
                          <span className="text-muted-foreground block min-h-4 truncate text-xs">
                            {vaults.find(({ id }) => id === row.vaultId)
                              ?.name ?? ""}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </TableCell>
                ) : null}
                {compact ? null : (
                  <TableCell>
                    <MethodBadge method={row.method} />
                  </TableCell>
                )}
                {/* No width of its own (the header gives it the slack), so a
                    long host or path is cut short here. */}
                <TableCell className="max-w-0">
                  <div
                    className={cn("flex min-w-0 items-center", endpoint.gap)}
                  >
                    {/* The provider is its mark alone, beside the
                        endpoint, named on hover. */}
                    <ActivityServiceMark
                      row={row}
                      provider={providerWords(
                        row,
                        appById(apps.data, row.provider),
                      )}
                      size={endpoint.mark}
                    />
                    <button
                      type="button"
                      aria-haspopup="dialog"
                      aria-label={`Details of ${row.method} ${host}${row.path || "/"}`}
                      title={`${requestWords(row)} · ${row.status} · ${row.latencyMs}ms`}
                      className="focus-visible:ring-ring block min-w-0 flex-1 cursor-pointer rounded-sm text-left outline-none focus-visible:ring-2"
                      onClick={(event) => openDetails(row, event.currentTarget)}
                    >
                      <span
                        className={cn(
                          "block truncate font-medium",
                          endpoint.host,
                        )}
                        translate="no"
                      >
                        {host}
                      </span>
                      <span
                        className="text-muted-foreground block truncate font-mono text-xs"
                        translate="no"
                      >
                        {compact ? (
                          <>
                            <MethodWord method={row.method} />{" "}
                          </>
                        ) : null}
                        {row.path || "/"}
                      </span>
                    </button>
                  </div>
                </TableCell>
                <TableCell>
                  <StatusCode status={row.status} />
                </TableCell>
                <TableCell className="whitespace-nowrap">
                  {steppedIn(row.result) ? (
                    <>
                      <OutcomeBadge
                        result={row.result}
                        approval={row.approval}
                      />
                      {row.answeredBy ? (
                        <AnsweredBy answeredBy={row.answeredBy} />
                      ) : null}
                    </>
                  ) : row.result === "allowed" ? (
                    // Let through: said quietly, so the column never reads
                    // as empty and the gateway's own steps stand out.
                    <span className="text-muted-foreground text-sm">
                      {RESULT_WORDS.allowed}
                    </span>
                  ) : null}
                </TableCell>
                {compact ? null : (
                  <TableCell className="text-right">
                    <span className="text-muted-foreground font-mono text-xs tabular-nums">
                      {row.latencyMs}ms
                    </span>
                  </TableCell>
                )}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      <ActivityDetailDialog
        orgId={orgId}
        row={details?.row ?? null}
        open={details?.open ?? false}
        onOpenChange={(open) => {
          if (!open) point();
          setDetails((last) => (last ? { ...last, open } : null));
        }}
        onCloseAutoFocus={returnFocus}
        showVault={showVault}
        showSession={showSession}
        sessionHref={sessionHref}
      />
    </div>
  );
};
