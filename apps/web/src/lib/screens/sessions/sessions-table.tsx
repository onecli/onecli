"use client";

import { RotateCcw } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";
import { Badge } from "@onecli/ui/components/badge";
import type {
  AgentSessionSummary,
  SessionListState,
} from "@/lib/api/v2-agent-sessions";
import { sessionPath } from "@/lib/navigation";
import { SessionName } from "./session-name";
import { SessionNameSkeleton } from "./session-name-skeleton";
import { SessionRowMenu } from "./session-row-menu";
import {
  SESSION_STATUS_WORDS,
  endsLabel,
  isNotOver,
  lastUsed,
  momentOf,
  serviceCountLabel,
  sessionEndedAt,
} from "./session-words";
import { StartedBy } from "./started-by";

export interface SessionsTableProps {
  orgId: string;
  /** Which half of the list this is: it names the last column. */
  state: SessionListState;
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
  /** Unset where a row that is over offers nothing: the list then has no
   *  action column once nothing in it is live. */
  onStartAgain?: (
    session: AgentSessionSummary,
    opener: HTMLElement | null,
  ) => void;
  /** Leaves "Started by" out: the list is one starter's own. */
  hideStartedBy?: boolean;
}

/**
 * The width of the table (its `@container`) each optional column shows
 * from. Not the screen's: beside an open sidebar a tablet's table is
 * narrower than a phone's. Each step leaves the name 200px or more.
 */
const SHOWN = {
  services: "hidden @lg:table-cell",
  lastUsed: "hidden @2xl:table-cell",
  startedBy: "hidden @4xl:table-cell",
} as const;

const SKELETON_ROWS = [0, 1, 2, 3];

/**
 * One vault's agent sessions, a row each. Its columns are what `GET
 * /v2/agent-sessions` returns. In a narrow table the name, when it ends
 * and its action always stay, and Start again is its icon alone. A live row's action is its menu (Change
 * end, End). A row that is over offers Start again.
 */
export const SessionsTable = ({
  orgId,
  state,
  sessions,
  stale = false,
  onChangeEnd,
  onEnd,
  onStartAgain,
  hideStartedBy = false,
}: SessionsTableProps) => {
  // A live row has its menu. One that is over has Start again, or nothing.
  const hasActions = state === "live" || onStartAgain !== undefined;
  return (
    <div
      className="bg-card @container overflow-hidden rounded-lg border"
      aria-busy={sessions === undefined || stale}
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Session</TableHead>
            {hideStartedBy ? null : (
              <TableHead className={cn("w-64", SHOWN.startedBy)}>
                Started by
              </TableHead>
            )}
            <TableHead className={cn("w-28", SHOWN.services)}>
              Services
            </TableHead>
            <TableHead className={cn("w-36", SHOWN.lastUsed)}>
              Last used
            </TableHead>
            <TableHead className="w-32">
              {state === "live" ? "Ends" : "Ended"}
            </TableHead>
            {hasActions ? (
              <TableHead
                className={state === "live" ? "w-12" : "w-12 @5xl:w-36"}
              >
                <span className="sr-only">Actions</span>
              </TableHead>
            ) : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {sessions === undefined
            ? SKELETON_ROWS.map((row) => (
                // A real row's shape: the name with its tile and line, the
                // columns' words, the action.
                <TableRow key={row} aria-hidden="true">
                  <TableCell>
                    <SessionNameSkeleton />
                  </TableCell>
                  {hideStartedBy ? null : (
                    <TableCell className={SHOWN.startedBy}>
                      <Skeleton className="h-4 w-40" />
                    </TableCell>
                  )}
                  <TableCell className={SHOWN.services}>
                    <Skeleton className="h-4 w-16" />
                  </TableCell>
                  <TableCell className={SHOWN.lastUsed}>
                    <Skeleton className="h-4 w-20" />
                  </TableCell>
                  <TableCell>
                    <Skeleton className="h-4 w-20" />
                  </TableCell>
                  {hasActions ? (
                    <TableCell className="py-1 text-right">
                      <Skeleton className="ml-auto size-8 rounded-none" />
                    </TableCell>
                  ) : null}
                </TableRow>
              ))
            : sessions.map((session) => {
                const stopped = sessionEndedAt(session);
                return (
                  <TableRow key={session.id}>
                    <TableCell className="max-w-0">
                      <SessionName
                        session={session}
                        href={sessionPath(orgId, session.vaultId, session.id)}
                      >
                        {session.status === "paused" ? (
                          <Badge variant="ask" className="self-start">
                            {SESSION_STATUS_WORDS.paused}
                          </Badge>
                        ) : null}
                      </SessionName>
                    </TableCell>
                    {hideStartedBy ? null : (
                      <TableCell
                        className={cn(
                          "text-muted-foreground max-w-64 whitespace-normal break-words",
                          SHOWN.startedBy,
                        )}
                      >
                        <StartedBy
                          orgId={orgId}
                          vaultId={session.vaultId}
                          startedBy={session.startedBy}
                        />
                      </TableCell>
                    )}
                    <TableCell className={SHOWN.services}>
                      {serviceCountLabel(session.serviceCount)}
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
                    <TableCell className="text-muted-foreground whitespace-normal">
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
                      ) : (
                        <span className="flex flex-col">
                          {stopped ? (
                            <time dateTime={stopped} title={momentOf(stopped)}>
                              {endsLabel(session)}
                            </time>
                          ) : null}
                          <span className="text-xs">
                            {SESSION_STATUS_WORDS[session.status]}
                          </span>
                        </span>
                      )}
                    </TableCell>
                    {hasActions ? (
                      <TableCell className="py-1 text-right">
                        {isNotOver(session) ? (
                          <SessionRowMenu
                            name={session.name}
                            onChangeEnd={(opener) =>
                              onChangeEnd(session, opener)
                            }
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
      {sessions === undefined ? (
        <span className="sr-only">Loading agent sessions</span>
      ) : null}
    </div>
  );
};
