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
import type { AuthKey } from "@/lib/api/v2-machines";
import { dayOrWords } from "@/lib/screens/keys/key-words";
import {
  AUTH_KEYS_SHOWN as SHOWN,
  AuthKeysTableHead,
} from "./auth-keys-table-head";
import { AuthKeysTableSkeleton } from "./auth-keys-table-skeleton";
import { IDLE_END_CELL, authKeyStopped } from "./machine-words";

export interface AuthKeysTableProps {
  /** The rows. `undefined` while the first answer is on its way. */
  authKeys: AuthKey[] | undefined;
  /** Whether each row offers Revoke. */
  canRevoke: boolean;
  /** The time the rows are judged against, in milliseconds. */
  now: number;
  /** `opener` is the row's button, to give the keyboard back to. */
  onRevoke: (authKey: AuthKey, opener: HTMLElement) => void;
}

/**
 * A machine's auth keys. Its columns are what `GET
 * /v2/machines/{id}/auth-keys` returns. No column shows any part of a
 * key itself: the API never returns one here. A revoked key is not listed.
 * On a narrow screen the days give way, and the name and Revoke stay.
 */
export const AuthKeysTable = ({
  authKeys,
  canRevoke,
  now,
  onRevoke,
}: AuthKeysTableProps) => {
  if (authKeys === undefined)
    return (
      <div aria-busy="true">
        <AuthKeysTableSkeleton canRevoke={canRevoke} />
        <span className="sr-only">Loading auth keys</span>
      </div>
    );
  return (
    <div className="bg-card @container overflow-hidden rounded-lg border">
      <Table>
        <AuthKeysTableHead canRevoke={canRevoke} />
        <TableBody>
          {authKeys.map((authKey) => {
            const expired = authKeyStopped(authKey, now);
            return (
              <TableRow key={authKey.id}>
                <TableCell className="max-w-0 whitespace-normal">
                  <span
                    className={cn(
                      "block truncate text-sm font-medium",
                      expired && "text-muted-foreground",
                    )}
                    title={authKey.name}
                  >
                    {authKey.name}
                  </span>
                </TableCell>
                <TableCell
                  className={cn("text-muted-foreground", SHOWN.created)}
                >
                  <time dateTime={authKey.createdAt}>
                    {dayOrWords(authKey.createdAt, "")}
                  </time>
                </TableCell>
                <TableCell
                  className={cn("text-muted-foreground", SHOWN.lastUsed)}
                >
                  {dayOrWords(authKey.lastUsedAt, "Never")}
                </TableCell>
                {/* Expired is a badge, taller than a line of words: the
                    cell gives it the room, so the row keeps the height of
                    the others, and of the skeleton's. */}
                <TableCell
                  className={cn("text-muted-foreground", expired && "py-2")}
                >
                  {expired ? (
                    <Badge variant="outline">Expired</Badge>
                  ) : (
                    dayOrWords(authKey.expiresAt, IDLE_END_CELL)
                  )}
                </TableCell>
                {canRevoke ? (
                  <TableCell className="py-1 text-right">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:text-destructive"
                      aria-label={`Revoke ${authKey.name}`}
                      onClick={(event) =>
                        onRevoke(authKey, event.currentTarget)
                      }
                    >
                      Revoke
                    </Button>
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
