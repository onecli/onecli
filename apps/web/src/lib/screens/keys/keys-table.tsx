"use client";

import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";
import type { Key } from "@/lib/api/v2-keys";
import {
  KEY_PERMISSION_WORDS,
  dayOrWords,
  isExpired,
  madeByWords,
} from "./key-words";
import { KeysTableHeader } from "./keys-table-header";
import { KeysTableSkeleton } from "./keys-table-skeleton";

export interface KeysTableProps {
  /** The rows. `undefined` while the first answer is on its way. */
  keys: Key[] | undefined;
  /** The time the rows are judged against, in milliseconds. */
  now: number;
  /** `opener` is the row's button, to give the keyboard back to. */
  onRevoke: (key: Key, opener: HTMLElement) => void;
}

/**
 * The person's API keys. Its columns are what `GET /v2/keys` returns. No
 * column shows any part of a key itself: the API never returns one here.
 * On a narrow screen the days give way, and the name, what the key may do
 * and "Revoke" stay.
 */
export const KeysTable = ({ keys, now, onRevoke }: KeysTableProps) => {
  if (keys === undefined) return <KeysTableSkeleton />;
  return (
    <div className="bg-card overflow-hidden rounded-lg border">
      <Table>
        <KeysTableHeader />
        <TableBody>
          {keys.map((key) => {
            const expired = isExpired(key, now);
            const madeBy = madeByWords(key);
            return (
              <TableRow key={key.id}>
                <TableCell className="max-w-0 whitespace-normal">
                  <span
                    className={cn(
                      "block truncate text-sm font-medium",
                      expired && "text-muted-foreground",
                    )}
                    title={key.name}
                  >
                    {key.name}
                  </span>
                  {madeBy !== null ? (
                    <span className="text-muted-foreground block truncate text-xs">
                      {madeBy}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell>
                  <span className="flex flex-wrap gap-1">
                    {KEY_PERMISSION_WORDS.filter((words) =>
                      key.permissions.includes(words.value),
                    ).map((words) => (
                      <Badge
                        key={words.value}
                        variant={
                          words.value === "approve" ? "ask" : "secondary"
                        }
                      >
                        {words.label}
                      </Badge>
                    ))}
                  </span>
                </TableCell>
                <TableCell className="text-muted-foreground hidden md:table-cell">
                  <time dateTime={key.createdAt}>
                    {dayOrWords(key.createdAt, "")}
                  </time>
                </TableCell>
                <TableCell className="text-muted-foreground hidden lg:table-cell">
                  {dayOrWords(key.lastUsedAt, "Never")}
                </TableCell>
                <TableCell className="text-muted-foreground hidden sm:table-cell">
                  {expired ? (
                    <Badge variant="outline">Expired</Badge>
                  ) : (
                    dayOrWords(key.expiresAt, "No expiry")
                  )}
                </TableCell>
                <TableCell className="py-1 text-right">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-destructive hover:text-destructive"
                    aria-label={`Revoke ${key.name}`}
                    onClick={(event) => onRevoke(key, event.currentTarget)}
                  >
                    Revoke
                  </Button>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
};
