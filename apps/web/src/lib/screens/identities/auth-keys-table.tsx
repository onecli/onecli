"use client";

import { Badge } from "@onecli/ui/components/badge";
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
import type { AuthKey } from "@/lib/api/v2-identities";
import { dayOrWords, isExpired } from "@/lib/screens/keys/key-words";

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

const SKELETON_ROWS = [0, 1];

/**
 * An identity's auth keys. Its columns are what `GET
 * /v2/identities/{id}/auth-keys` returns. No column shows any part of a
 * key itself: the API never returns one here. A revoked key is not listed.
 * On a narrow screen the days give way, and the name and Revoke stay.
 */
export const AuthKeysTable = ({
  authKeys,
  canRevoke,
  now,
  onRevoke,
}: AuthKeysTableProps) => (
  <div
    className="bg-card @container overflow-hidden rounded-lg border"
    aria-busy={authKeys === undefined}
  >
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead className="hidden w-32 @2xl:table-cell">Created</TableHead>
          <TableHead className="hidden w-32 @lg:table-cell">
            Last used
          </TableHead>
          <TableHead className="w-32">Expires</TableHead>
          {canRevoke ? (
            <TableHead className="w-24">
              <span className="sr-only">Actions</span>
            </TableHead>
          ) : null}
        </TableRow>
      </TableHeader>
      <TableBody>
        {authKeys === undefined
          ? SKELETON_ROWS.map((row) => (
              <TableRow key={row} aria-hidden="true">
                <TableCell colSpan={canRevoke ? 5 : 4}>
                  <Skeleton className="h-5 w-full" />
                </TableCell>
              </TableRow>
            ))
          : authKeys.map((authKey) => {
              const expired = isExpired(authKey, now);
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
                  <TableCell className="text-muted-foreground hidden @2xl:table-cell">
                    <time dateTime={authKey.createdAt}>
                      {dayOrWords(authKey.createdAt, "")}
                    </time>
                  </TableCell>
                  <TableCell className="text-muted-foreground hidden @lg:table-cell">
                    {dayOrWords(authKey.lastUsedAt, "Never")}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {expired ? (
                      <Badge variant="outline">Expired</Badge>
                    ) : (
                      dayOrWords(authKey.expiresAt, "")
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
    {authKeys === undefined ? (
      <span className="sr-only">Loading auth keys</span>
    ) : null}
  </div>
);
