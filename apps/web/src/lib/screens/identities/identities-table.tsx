"use client";

import Link from "next/link";
import { Badge } from "@onecli/ui/components/badge";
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
import type { Identity } from "@/lib/api/v2-identities";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { identityPath } from "@/lib/navigation";
import { lastUsed, momentOf } from "@/lib/screens/sessions/session-words";
import { UNUSED_AFTER_DAYS, isUnused, madeByLabel } from "./identity-words";

export interface IdentitiesTableProps {
  orgId: string;
  vaultId: string;
  /** The page's rows. `undefined` while the first answer is on its way. */
  identities: Identity[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** The time the rows are judged against, in milliseconds. */
  now: number;
}

/**
 * The width of the table (its `@container`) each optional column shows
 * from. Not the screen's: beside an open sidebar a tablet's table is
 * narrower than a phone's. Each step leaves the name 190px or more.
 */
const SHOWN = {
  authKeys: "hidden @md:table-cell",
  lastUsed: "hidden @xl:table-cell",
  madeBy: "hidden @4xl:table-cell",
} as const;

const SKELETON_ROWS = [0, 1, 2];

/**
 * A vault's identities, a row each. Its columns are what `GET
 * /v2/vaults/{id}/identities` returns: no column shows any part of an auth
 * key, which no read returns. On a narrow screen the name and the live
 * sessions stay. A name and a description are a person's own words:
 * always drawn as text.
 */
export const IdentitiesTable = ({
  orgId,
  vaultId,
  identities,
  stale = false,
  now,
}: IdentitiesTableProps) => (
  <div
    className="bg-card @container overflow-hidden rounded-lg border"
    aria-busy={identities === undefined || stale}
  >
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Identity</TableHead>
          <TableHead className="w-32">Live sessions</TableHead>
          <TableHead className={cn("w-28", SHOWN.authKeys)}>
            Auth keys
          </TableHead>
          <TableHead className={cn("w-36", SHOWN.lastUsed)}>
            Last used
          </TableHead>
          <TableHead className={cn("w-56", SHOWN.madeBy)}>Made by</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {identities === undefined
          ? SKELETON_ROWS.map((row) => (
              <TableRow key={row} aria-hidden="true">
                <TableCell>
                  <Skeleton className="h-4 w-40 max-w-full" />
                </TableCell>
                <TableCell>
                  <Skeleton className="h-4 w-8" />
                </TableCell>
                <TableCell className={SHOWN.authKeys}>
                  <Skeleton className="h-4 w-8" />
                </TableCell>
                <TableCell className={SHOWN.lastUsed}>
                  <Skeleton className="h-4 w-20" />
                </TableCell>
                <TableCell className={SHOWN.madeBy}>
                  <Skeleton className="h-4 w-32" />
                </TableCell>
              </TableRow>
            ))
          : identities.map((identity) => (
              <TableRow key={identity.id}>
                <TableCell className="max-w-0 whitespace-normal">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <Link
                        href={identityPath(orgId, vaultId, identity.id)}
                        className={cn(
                          TEXT_LINK_CLASS,
                          "line-clamp-2 min-w-0 text-sm font-medium break-words",
                        )}
                        title={identity.name}
                      >
                        {identity.name}
                      </Link>
                      {identity.paused ? (
                        <Badge variant="ask">Paused</Badge>
                      ) : null}
                      {isUnused(identity, now) ? (
                        <Badge variant="outline">
                          Unused for {UNUSED_AFTER_DAYS} days
                        </Badge>
                      ) : null}
                    </div>
                    {identity.description ? (
                      <span
                        className="text-muted-foreground truncate text-xs"
                        title={identity.description}
                      >
                        {identity.description}
                      </span>
                    ) : null}
                  </div>
                </TableCell>
                <TableCell>
                  {identity.liveSessionCount.toLocaleString()}
                </TableCell>
                <TableCell className={SHOWN.authKeys}>
                  {identity.authKeyCount.toLocaleString()}
                </TableCell>
                <TableCell
                  className={cn("text-muted-foreground", SHOWN.lastUsed)}
                >
                  {identity.lastUsedAt ? (
                    <time
                      dateTime={identity.lastUsedAt}
                      title={momentOf(identity.lastUsedAt)}
                    >
                      {lastUsed(identity, now)}
                    </time>
                  ) : (
                    lastUsed(identity, now)
                  )}
                </TableCell>
                <TableCell
                  className={cn(
                    "text-muted-foreground max-w-56 break-words whitespace-normal",
                    SHOWN.madeBy,
                  )}
                >
                  {madeByLabel(identity)}
                </TableCell>
              </TableRow>
            ))}
      </TableBody>
    </Table>
    {identities === undefined ? (
      <span className="sr-only">Loading identities</span>
    ) : null}
  </div>
);
