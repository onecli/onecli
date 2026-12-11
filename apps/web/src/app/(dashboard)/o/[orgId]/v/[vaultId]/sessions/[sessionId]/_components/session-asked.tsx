"use client";

import { Badge } from "@onecli/ui/components/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@onecli/ui/components/table";
import { useSessionAccessRequests } from "@/hooks/use-access-requests";
import { useApps } from "@/hooks/use-apps";
import {
  ACCESS_REQUESTS_PAGE_SIZE,
  type AccessRequest,
} from "@/lib/api/v2-access-requests";
import { ListPager } from "@/lib/screens/list-pager";
import { pageRange } from "@/lib/screens/page-trail";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import {
  ACCESS_STATUS_WORDS,
  asksFor,
} from "@/lib/screens/sessions/access-request-words";
import { momentOf } from "@/lib/screens/sessions/session-words";
import { TableSkeleton } from "@/lib/screens/skeletons/table-skeleton";

export interface SessionAskedProps {
  session: { id: string; vaultId: string };
  /** `?cursor=`: the page of the list, or null for the first. */
  cursor: string | null;
  /** The URL of this tab at another page of the list. */
  hrefOf: (cursor: string | null) => string;
  /** The request a link named (`?request=`): its row is marked. */
  markedId: string | null;
}

const STATUS_BADGE = {
  pending: "ask",
  allowed: "allow",
  denied: "never",
  expired: "secondary",
} as const satisfies Record<
  AccessRequest["status"],
  React.ComponentProps<typeof Badge>["variant"]
>;

/**
 * Everything a session asked for, newest first, answered or not: what, the
 * reason in quotes, when, and how it ended. Read from the server, a page
 * at a time, so a request answered days ago is still here. What still
 * waits is answered in the cards above the tabs.
 */
export const SessionAsked = ({
  session,
  cursor,
  hrefOf,
  markedId,
}: SessionAskedProps) => {
  const asked = useSessionAccessRequests(session.id, cursor);
  const rows = asked.data?.data;
  const nextCursor = asked.data?.nextCursor ?? null;
  const needsCatalogue =
    rows?.some(
      (request) => request.kind === "service" && request.service === null,
    ) ?? false;
  const apps = useApps({ enabled: needsCatalogue, vaultId: session.vaultId });

  if (asked.isError)
    return (
      <ScreenError
        title="Could not load what this session asked for"
        requestId={requestIdOf(asked.error)}
        onRetry={() => void asked.refetch()}
        retrying={asked.isFetching}
      />
    );
  if (rows === undefined)
    return (
      <div aria-busy="true">
        <TableSkeleton rows={3} />
        <span className="sr-only">Loading what this session asked for</span>
      </div>
    );
  if (rows.length === 0 && cursor === null)
    return (
      <div className="bg-card flex flex-col items-center gap-2 rounded-lg border px-4 py-10 text-center">
        <p className="text-sm font-medium">This session asked for nothing</p>
        <p className="text-muted-foreground text-sm">
          When its agent asks for one more service, or for more time, the
          request shows here and waits for a person.
        </p>
      </div>
    );

  return (
    <div className="flex flex-col gap-4">
      <div
        className="bg-card overflow-hidden rounded-lg border"
        aria-busy={asked.isPlaceholderData}
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>It asked</TableHead>
              <TableHead className="hidden w-44 sm:table-cell">When</TableHead>
              <TableHead className="w-28">Answer</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((request) => (
              <TableRow
                key={request.id}
                aria-current={request.id === markedId ? "true" : undefined}
                className={
                  request.id === markedId ? "bg-ask-wash/50" : undefined
                }
              >
                <TableCell className="max-w-0 whitespace-normal">
                  <p className="text-sm break-words first-letter:uppercase">
                    {asksFor(request, apps.data)}
                  </p>
                  {request.reason ? (
                    <p className="text-muted-foreground text-xs break-words">
                      “{request.reason}”
                    </p>
                  ) : null}
                </TableCell>
                <TableCell className="text-muted-foreground hidden sm:table-cell">
                  <time dateTime={request.createdAt}>
                    {momentOf(request.createdAt)}
                  </time>
                </TableCell>
                <TableCell>
                  <Badge
                    variant={STATUS_BADGE[request.status]}
                    title={
                      request.decidedAt
                        ? momentOf(request.decidedAt)
                        : undefined
                    }
                  >
                    {ACCESS_STATUS_WORDS[request.status]}
                  </Badge>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {cursor !== null || nextCursor !== null ? (
        <ListPager
          noun="requests"
          range={
            cursor === null
              ? pageRange(1, ACCESS_REQUESTS_PAGE_SIZE, rows.length)
              : null
          }
          loading={asked.isPlaceholderData}
          previousHref={null}
          firstHref={cursor === null ? null : hrefOf(null)}
          nextHref={
            nextCursor && !asked.isPlaceholderData ? hrefOf(nextCursor) : null
          }
        />
      ) : null}
    </div>
  );
};
