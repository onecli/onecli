"use client";

import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { ExactTimeTip } from "@/lib/components/exact-time-tip";
import { plainClick } from "@/lib/plain-click";
import { pushUrl } from "@/lib/shallow-url";
import { useApps } from "@/hooks/use-apps";
import { SessionEndCell } from "./session-end-cell";
import { SessionName } from "./session-name";
import { withSessionPanelTab } from "./session-panel-place";
import { SessionRowMenu } from "./session-row-menu";
import { SessionServiceIcons } from "./session-service-icons";
import { SessionStatusBadge } from "./session-status-badge";
import {
  SESSIONS_SHOWN as SHOWN,
  SessionsTableHead,
} from "./sessions-table-head";
import { SessionsTableSkeleton } from "./sessions-table-skeleton";
import { dayOf, isNotOver, lastUsed } from "./session-words";

export interface SessionsTableProps {
  /** Where a session opens. */
  hrefOf: (session: AgentSessionSummary) => string;
  /** `hrefOf` is this page with the session's panel over it: the whole
   *  row opens it, in place. Left out: the name alone is a link, to
   *  another page. */
  inPlace?: boolean;
  /** The page's rows. `undefined` while the first answer is on its way. */
  sessions: AgentSessionSummary[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** Each is given the row's own button, to give the keyboard back to. */
  onRename: (session: AgentSessionSummary, opener: HTMLElement | null) => void;
  onChangeEnd: (
    session: AgentSessionSummary,
    opener: HTMLElement | null,
  ) => void;
  onEnd: (session: AgentSessionSummary, opener: HTMLElement | null) => void;
}

/**
 * One vault's agent sessions, a row each. Its columns are what `GET
 * /v2/agent-sessions` returns: Requests is how many the session has sent
 * through the gateway, whatever was decided. Who started a session is its
 * picture (`SessionTile`, named on hover), and in words on the session
 * itself. In a narrow table the name, its status and its menu always stay.
 * Every row has the one menu (`SessionRowMenu`), with the same lines on
 * every row. The columns keep their place from one tab to the other.
 */
export const SessionsTable = ({
  hrefOf,
  inPlace = false,
  sessions,
  stale = false,
  onRename,
  onChangeEnd,
  onEnd,
}: SessionsTableProps) => {
  // The catalogue has the apps' marks. Read once for the list, and only
  // when a row has an app among its services.
  const apps = useApps({
    vaultId: sessions?.[0]?.vaultId,
    enabled:
      sessions?.some((session) =>
        session.services.some((service) => service.kind === "app"),
      ) ?? false,
  });
  if (sessions === undefined)
    return (
      <div aria-busy="true">
        <SessionsTableSkeleton />
        <span className="sr-only">Loading agent sessions</span>
      </div>
    );
  return (
    <div
      className="bg-card @container overflow-hidden rounded-lg border"
      aria-busy={stale}
    >
      <Table>
        <SessionsTableHead />
        <TableBody>
          {sessions.map((session) => {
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
                  <SessionServiceIcons
                    services={session.services}
                    apps={apps.data}
                    href={withSessionPanelTab(hrefOf(session), "services")}
                    inPlace={inPlace}
                  />
                </TableCell>
                <TableCell
                  className={cn(
                    "text-muted-foreground tabular-nums",
                    SHOWN.requests,
                  )}
                >
                  {session.requestCount.toLocaleString()}
                  {session.requestCountCapped ? "+" : null}
                </TableCell>
                <TableCell
                  className={cn("text-muted-foreground", SHOWN.created)}
                >
                  <ExactTimeTip iso={session.createdAt}>
                    {dayOf(session.createdAt)}
                  </ExactTimeTip>
                </TableCell>
                <TableCell
                  className={cn("text-muted-foreground", SHOWN.expires)}
                >
                  <SessionEndCell session={session} />
                </TableCell>
                <TableCell
                  className={cn("text-muted-foreground", SHOWN.lastUsed)}
                >
                  {session.lastUsedAt ? (
                    <ExactTimeTip iso={session.lastUsedAt}>
                      {lastUsed(session)}
                    </ExactTimeTip>
                  ) : (
                    lastUsed(session)
                  )}
                </TableCell>
                <TableCell>
                  <SessionStatusBadge status={session.status} />
                </TableCell>
                <TableCell className="py-1 text-right">
                  <SessionRowMenu
                    name={session.name}
                    live={isNotOver(session)}
                    logsHref={hrefOf(session)}
                    inPlace={inPlace}
                    onRename={(opener) => onRename(session, opener)}
                    onChangeEnd={(opener) => onChangeEnd(session, opener)}
                    onEnd={(opener) => onEnd(session, opener)}
                  />
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
};
