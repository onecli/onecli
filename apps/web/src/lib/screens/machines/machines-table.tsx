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
import type { Machine } from "@/lib/api/v2-machines";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { machinePath } from "@/lib/navigation";
import { lastUsed, momentOf } from "@/lib/screens/sessions/session-words";
import { MachineTile } from "./machine-tile";
import { UNUSED_AFTER_DAYS, isUnused, madeByLabel } from "./machine-words";

export interface MachinesTableProps {
  orgId: string;
  vaultId: string;
  /** The page's rows. `undefined` while the first answer is on its way. */
  machines: Machine[] | undefined;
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
 * A vault's machines, a row each. Its columns are what `GET
 * /v2/vaults/{id}/machines` returns: no column shows any part of an auth
 * key, which no read returns. On a narrow screen the name and the live
 * sessions stay. A name and a description are a person's own words:
 * always drawn as text.
 */
export const MachinesTable = ({
  orgId,
  vaultId,
  machines,
  stale = false,
  now,
}: MachinesTableProps) => (
  <div
    className="bg-card @container overflow-hidden rounded-lg border"
    aria-busy={machines === undefined || stale}
  >
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Machine</TableHead>
          <TableHead className="w-32">Active sessions</TableHead>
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
        {machines === undefined
          ? SKELETON_ROWS.map((row) => (
              <TableRow key={row} aria-hidden="true">
                <TableCell>
                  <div className="flex items-center gap-3">
                    <Skeleton className="hidden size-8 shrink-0 sm:block" />
                    <Skeleton className="h-4 w-40 max-w-full" />
                  </div>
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
          : machines.map((machine) => (
              <TableRow key={machine.id}>
                <TableCell className="max-w-0 whitespace-normal">
                  <div className="flex min-w-0 items-center gap-3">
                    <MachineTile id={machine.id} className="hidden sm:flex" />
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <Link
                          href={machinePath(orgId, vaultId, machine.id)}
                          className={cn(
                            TEXT_LINK_CLASS,
                            "line-clamp-2 min-w-0 text-sm font-medium break-words",
                          )}
                          title={machine.name}
                        >
                          {machine.name}
                        </Link>
                        {machine.paused ? (
                          <Badge variant="ask">Paused</Badge>
                        ) : null}
                        {isUnused(machine, now) ? (
                          <Badge variant="outline">
                            Unused for {UNUSED_AFTER_DAYS} days
                          </Badge>
                        ) : null}
                      </div>
                      {machine.description ? (
                        <span
                          className="text-muted-foreground truncate text-xs"
                          title={machine.description}
                        >
                          {machine.description}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </TableCell>
                <TableCell>
                  {machine.liveSessionCount.toLocaleString()}
                </TableCell>
                <TableCell className={SHOWN.authKeys}>
                  {machine.authKeyCount.toLocaleString()}
                </TableCell>
                <TableCell
                  className={cn("text-muted-foreground", SHOWN.lastUsed)}
                >
                  {machine.lastUsedAt ? (
                    <time
                      dateTime={machine.lastUsedAt}
                      title={momentOf(machine.lastUsedAt)}
                    >
                      {lastUsed(machine, now)}
                    </time>
                  ) : (
                    lastUsed(machine, now)
                  )}
                </TableCell>
                <TableCell
                  className={cn(
                    "text-muted-foreground max-w-56 break-words whitespace-normal",
                    SHOWN.madeBy,
                  )}
                >
                  {madeByLabel(machine)}
                </TableCell>
              </TableRow>
            ))}
      </TableBody>
    </Table>
    {machines === undefined ? (
      <span className="sr-only">Loading machines</span>
    ) : null}
  </div>
);
