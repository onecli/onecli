"use client";

import Link from "next/link";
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
import {
  SERVICE_SESSIONS_SHOWN,
  useServiceSessions,
} from "@/hooks/use-agent-sessions";
import type { Service } from "@/lib/api/v2-services";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { sessionPath, vaultPath } from "@/lib/navigation";
import { requestIdOf } from "@/lib/screens/refusals";
import { listedButNotGiven } from "@/lib/screens/services/service-words";
import { SessionName } from "@/lib/screens/sessions/session-name";
import { SessionNameSkeleton } from "@/lib/screens/sessions/session-name-skeleton";
import {
  endsLabel,
  lastUsed,
  momentOf,
} from "@/lib/screens/sessions/session-words";

export interface ServiceSessionsProps {
  orgId: string;
  service: Pick<Service, "id" | "vaultId" | "permissionSummary">;
  /** The time the columns are measured from. Now, unless a test pins it. */
  now?: number;
}

const SKELETON_ROWS = [0, 1];

/**
 * "Agent sessions that list it": the live sessions that list this service.
 * Not every session on the vault, and listing is not getting: what each
 * may do with it is the service's own permission, the same for all of
 * them, so at Never or with none set a line says they get nothing. The first few only,
 * then a link to the vault's Agent sessions for the rest.
 */
export const ServiceSessions = ({
  orgId,
  service,
  now,
}: ServiceSessionsProps) => {
  const sessions = useServiceSessions(service.vaultId, service.id);
  const rows = sessions.data?.data.slice(0, SERVICE_SESSIONS_SHOWN);
  const more =
    sessions.data !== undefined &&
    (sessions.data.data.length > SERVICE_SESSIONS_SHOWN ||
      sessions.data.nextCursor !== null);
  const sessionsTab = vaultPath(orgId, service.vaultId, "sessions");
  const notGiven = listedButNotGiven(service.permissionSummary);

  return (
    <section
      aria-labelledby="service-sessions"
      aria-busy={sessions.isPending}
      className="flex w-full max-w-2xl flex-col gap-2"
    >
      <h2 id="service-sessions" className="text-sm font-medium">
        Agent sessions that list it
      </h2>
      {notGiven ? (
        <p className="text-muted-foreground text-sm">{notGiven}</p>
      ) : null}
      {sessions.isError ? (
        <div
          role="alert"
          className="bg-card flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4 text-sm"
        >
          <span>
            Could not load the agent sessions.
            {requestIdOf(sessions.error) ? (
              <span className="text-muted-foreground">
                {" "}
                Request id:{" "}
                <span className="font-mono">{requestIdOf(sessions.error)}</span>
              </span>
            ) : null}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void sessions.refetch()}
            disabled={sessions.isFetching}
          >
            Try again
          </Button>
        </div>
      ) : rows !== undefined && rows.length === 0 ? (
        <div className="bg-card text-muted-foreground flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4 text-sm">
          <span>No active agent session lists this service.</span>
          <Button asChild variant="outline" size="sm">
            <Link href={sessionsTab}>See agent sessions</Link>
          </Button>
        </div>
      ) : (
        <div className="bg-card overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Session</TableHead>
                <TableHead className="hidden w-36 sm:table-cell">
                  Last used
                </TableHead>
                <TableHead className="w-32 text-right">Ends</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows === undefined
                ? SKELETON_ROWS.map((row) => (
                    // A real row's shape: the name with its tile and line,
                    // when it was last used, when it ends.
                    <TableRow key={row} aria-hidden="true">
                      <TableCell>
                        <SessionNameSkeleton />
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">
                        <Skeleton className="h-4 w-20" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="ml-auto h-4 w-20" />
                      </TableCell>
                    </TableRow>
                  ))
                : rows.map((session) => (
                    <TableRow key={session.id}>
                      <TableCell className="max-w-0">
                        <SessionName
                          session={session}
                          href={sessionPath(orgId, service.vaultId, session.id)}
                        />
                      </TableCell>
                      <TableCell className="text-muted-foreground hidden sm:table-cell">
                        {lastUsed(session, now)}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-right">
                        {session.expiresAt ? (
                          <time
                            dateTime={session.expiresAt}
                            title={momentOf(session.expiresAt)}
                          >
                            {endsLabel(session, now)}
                          </time>
                        ) : (
                          endsLabel(session, now)
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
            </TableBody>
          </Table>
          {rows === undefined ? (
            <span className="sr-only">Loading agent sessions</span>
          ) : null}
        </div>
      )}
      {more ? (
        <Link
          href={sessionsTab}
          className={cn(
            TEXT_LINK_CLASS,
            "text-brand-ink self-start text-sm font-medium",
          )}
        >
          See every agent session on the vault
        </Link>
      ) : null}
    </section>
  );
};
