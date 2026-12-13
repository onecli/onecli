"use client";

import { RotateCcw } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { plainClick } from "@/lib/plain-click";
import { pushUrl } from "@/lib/shallow-url";
import { SessionName } from "./session-name";
import { SessionRowMenu } from "./session-row-menu";
import { SessionStatusBadge } from "./session-status-badge";
import {
  SESSIONS_SHOWN as SHOWN,
  SessionsTableHead,
  sessionsTableActions,
} from "./sessions-table-head";
import { SessionsTableSkeleton } from "./sessions-table-skeleton";
import {
  dayOf,
  endsLabel,
  isNotOver,
  lastUsed,
  momentOf,
  serviceCountLabel,
  sessionEndedAt,
  type SessionListTab,
} from "./session-words";

export interface SessionsTableProps {
  /** Where a session opens. */
  hrefOf: (session: AgentSessionSummary) => string;
  /** `hrefOf` is this page with the session's panel over it: the whole
   *  row opens it, in place. Left out: the name alone is a link, to
   *  another page. */
  inPlace?: boolean;
  /** Which tab of the list this is: with the sessions that are over among
   *  the rows, the last column has room for Start again. */
  state: SessionListTab;
  /** The page's rows. `undefined` while the first answer is on its way. */
  sessions: AgentSessionSummary[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** Each is given the row's own button, to give the keyboard back to. */
  onChangeEnd: (
    session: AgentSessionSummary,
    opener: HTMLElement | null,
  ) => void;
  onEnd: (session: AgentSessionSummary, opener: HTMLElement | null) => void;
  /** Unset where a row that is over offers nothing (an identity's own
   *  list). */
  onStartAgain?: (
    session: AgentSessionSummary,
    opener: HTMLElement | null,
  ) => void;
}

/**
 * One vault's agent sessions, a row each. Its columns are what `GET
 * /v2/agent-sessions` returns. Who started a session is its picture
 * (`SessionTile`, named on hover), and in words on the session itself. In
 * a narrow table the name, its status and its action always stay, and
 * Start again is its icon alone. A live row's action is its menu (Change
 * end, End). A row that is over offers Start again, where the list can
 * start one. The columns keep their place from one tab to the other.
 */
export const SessionsTable = ({
  hrefOf,
  inPlace = false,
  state,
  sessions,
  stale = false,
  onChangeEnd,
  onEnd,
  onStartAgain,
}: SessionsTableProps) => {
  const actions = sessionsTableActions({
    canStartAgain: onStartAgain !== undefined,
    state,
    sessions,
  });
  const hasActions = actions !== "none";
  if (sessions === undefined)
    return (
      <div aria-busy="true">
        <SessionsTableSkeleton actions={actions} />
        <span className="sr-only">Loading agent sessions</span>
      </div>
    );
  return (
    <div
      className="bg-card @container overflow-hidden rounded-lg border"
      aria-busy={stale}
    >
      <Table>
        <SessionsTableHead actions={actions} />
        <TableBody>
          {sessions.map((session) => {
            const stopped = sessionEndedAt(session);
            return (
              <TableRow
                key={session.id}
                className={inPlace ? "cursor-pointer" : undefined}
                // In place, the whole row opens the session, as its
                // name does: the panel opens over the list. A click on
                // the name, the menu or a button is that control's own.
                onClick={
                  inPlace
                    ? (event) => {
                        if (!plainClick(event)) return;
                        if (!(event.target instanceof Element)) return;
                        // A click in a portal (the row's menu) reaches
                        // the row through React, not through the page.
                        if (!event.currentTarget.contains(event.target)) return;
                        if (event.target.closest("a, button, [role='menu']"))
                          return;
                        pushUrl(hrefOf(session));
                      }
                    : undefined
                }
              >
                <TableCell className="max-w-0">
                  <SessionName
                    session={session}
                    href={hrefOf(session)}
                    inPlace={inPlace}
                  />
                </TableCell>
                <TableCell className={SHOWN.services}>
                  {serviceCountLabel(session.serviceCount)}
                </TableCell>
                <TableCell
                  className={cn("text-muted-foreground", SHOWN.created)}
                >
                  <time
                    dateTime={session.createdAt}
                    title={momentOf(session.createdAt)}
                  >
                    {dayOf(session.createdAt)}
                  </time>
                </TableCell>
                <TableCell
                  className={cn(
                    "text-muted-foreground whitespace-normal",
                    SHOWN.expires,
                  )}
                >
                  {isNotOver(session) ? (
                    session.expiresAt ? (
                      <time
                        dateTime={session.expiresAt}
                        title={momentOf(session.expiresAt)}
                      >
                        {endsLabel(session)}
                      </time>
                    ) : (
                      endsLabel(session)
                    )
                  ) : stopped ? (
                    <time dateTime={stopped} title={momentOf(stopped)}>
                      {endsLabel(session)}
                    </time>
                  ) : null}
                </TableCell>
                <TableCell
                  className={cn("text-muted-foreground", SHOWN.lastUsed)}
                >
                  {session.lastUsedAt ? (
                    <time
                      dateTime={session.lastUsedAt}
                      title={momentOf(session.lastUsedAt)}
                    >
                      {lastUsed(session)}
                    </time>
                  ) : (
                    lastUsed(session)
                  )}
                </TableCell>
                <TableCell>
                  <SessionStatusBadge status={session.status} />
                </TableCell>
                {hasActions ? (
                  <TableCell className="py-1 text-right">
                    {isNotOver(session) ? (
                      <SessionRowMenu
                        name={session.name}
                        onChangeEnd={(opener) => onChangeEnd(session, opener)}
                        onEnd={(opener) => onEnd(session, opener)}
                      />
                    ) : onStartAgain ? (
                      <Button
                        variant="outline"
                        size="sm"
                        // The words on the button come first in its name, so a person
                        // who says them (voice control) reaches it.
                        aria-label={`Start again: ${session.name}`}
                        onClick={(event) =>
                          onStartAgain(session, event.currentTarget)
                        }
                      >
                        <RotateCcw aria-hidden="true" />
                        <span className="sr-only @5xl:not-sr-only">
                          Start again
                        </span>
                      </Button>
                    ) : null}
                  </TableCell>
                ) : null}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
};
