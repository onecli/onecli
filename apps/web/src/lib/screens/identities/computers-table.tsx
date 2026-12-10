"use client";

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
import type { Identity } from "@/lib/api/v2-identities";
import { lastUsed, momentOf } from "@/lib/screens/sessions/session-words";
import { ComputerRowMenu } from "./computer-row-menu";

export interface ComputersTableProps {
  /** The rows. `undefined` while the first answer is on its way. */
  computers: Identity[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** Whether each row names its person: a vault's list does, a person's
   *  own list does not. */
  showOwner: boolean;
  /** The time the rows are judged against, in milliseconds. */
  now: number;
  /** Each opener is the row's own button, to give the keyboard back to. */
  onPause: (computer: Identity, opener: HTMLElement | null) => void;
  onRemove: (computer: Identity, opener: HTMLElement | null) => void;
}

const SKELETON_ROWS = [0, 1];

/**
 * People's computers, a row each: what `onecli login` made. One table for
 * both places a computer shows. A column shows from the width of the table
 * (its `@container`), not the screen's, so the name keeps its room beside
 * an open sidebar. A row has its menu only where the API says
 * the person may change that computer (`canChange`): the page works no
 * rule out itself.
 */
export const ComputersTable = ({
  computers,
  stale = false,
  showOwner,
  now,
  onPause,
  onRemove,
}: ComputersTableProps) => (
  <div
    className="bg-card @container overflow-hidden rounded-lg border"
    aria-busy={computers === undefined || stale}
  >
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Computer</TableHead>
          {showOwner ? (
            <TableHead className="hidden w-56 @2xl:table-cell">
              Person
            </TableHead>
          ) : null}
          <TableHead className="hidden w-32 @3xl:table-cell">
            Live sessions
          </TableHead>
          <TableHead className="hidden w-36 @md:table-cell">
            Last used
          </TableHead>
          <TableHead className="w-12">
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {computers === undefined
          ? SKELETON_ROWS.map((row) => (
              <TableRow key={row} aria-hidden="true">
                <TableCell colSpan={showOwner ? 5 : 4}>
                  <Skeleton className="h-5 w-full" />
                </TableCell>
              </TableRow>
            ))
          : computers.map((computer) => (
              <TableRow key={computer.id}>
                <TableCell className="max-w-0 whitespace-normal">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <span
                        className="line-clamp-2 min-w-0 text-sm font-medium break-words"
                        title={computer.name}
                      >
                        {computer.name}
                      </span>
                      {computer.paused ? (
                        <Badge variant="ask">Paused</Badge>
                      ) : null}
                    </div>
                    {showOwner && computer.owner ? (
                      // In a narrow table the person has no column of their own.
                      <span className="text-muted-foreground truncate text-xs @2xl:hidden">
                        {computer.owner.name}
                      </span>
                    ) : null}
                  </div>
                </TableCell>
                {showOwner ? (
                  <TableCell className="hidden max-w-56 @2xl:table-cell">
                    <span
                      className="block truncate"
                      title={computer.owner?.email}
                    >
                      {computer.owner?.name}
                    </span>
                  </TableCell>
                ) : null}
                <TableCell className="hidden @3xl:table-cell">
                  {computer.liveSessionCount.toLocaleString()}
                </TableCell>
                <TableCell className="text-muted-foreground hidden @md:table-cell">
                  {computer.lastUsedAt ? (
                    <time
                      dateTime={computer.lastUsedAt}
                      title={momentOf(computer.lastUsedAt)}
                    >
                      {lastUsed(computer, now)}
                    </time>
                  ) : (
                    lastUsed(computer, now)
                  )}
                </TableCell>
                <TableCell className="py-1 text-right">
                  {computer.canChange ? (
                    <ComputerRowMenu
                      computer={computer}
                      onPause={(opener) => onPause(computer, opener)}
                      onRemove={(opener) => onRemove(computer, opener)}
                    />
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
      </TableBody>
    </Table>
    {computers === undefined ? (
      <span className="sr-only">Loading computers</span>
    ) : null}
  </div>
);
