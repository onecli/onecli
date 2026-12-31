import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";
import { AUTH_KEYS_SHOWN, AuthKeysTableHead } from "./auth-keys-table-head";

const ROWS = [0, 1];

/** A bar on a line as tall as a row's words, so a row of bars is as tall
 *  as a row of keys. */
const LINE_BAR = "my-0.5 h-4";

export interface AuthKeysTableSkeletonProps {
  /** As the table draws it: with Revoke on each row, or without. */
  canRevoke: boolean;
}

/**
 * The auth keys table while its first page loads, in the table's own card
 * and header, each row a real row's shape: the name, the days and the
 * expiry, and Revoke. The machine's loading screen and the table draw this
 * same one, so nothing moves between them. Hidden from a screen reader:
 * the caller says it is loading.
 */
export const AuthKeysTableSkeleton = ({
  canRevoke,
}: AuthKeysTableSkeletonProps) => (
  <div
    aria-hidden="true"
    className="bg-card @container overflow-hidden rounded-lg border"
  >
    <Table>
      <AuthKeysTableHead canRevoke={canRevoke} />
      <TableBody>
        {ROWS.map((row) => (
          <TableRow key={row} className="hover:bg-transparent">
            {/* As the table's: the name gives way, never the columns. */}
            <TableCell className="max-w-0">
              <Skeleton className={cn(LINE_BAR, "w-32 max-w-full")} />
            </TableCell>
            <TableCell className={AUTH_KEYS_SHOWN.created}>
              <Skeleton className={cn(LINE_BAR, "w-20")} />
            </TableCell>
            <TableCell className={AUTH_KEYS_SHOWN.lastUsed}>
              <Skeleton className={cn(LINE_BAR, "w-20")} />
            </TableCell>
            <TableCell>
              <Skeleton className={cn(LINE_BAR, "w-20")} />
            </TableCell>
            {canRevoke ? (
              <TableCell className="py-1 text-right">
                <Skeleton className="ml-auto h-7 w-16" />
              </TableCell>
            ) : null}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  </div>
);
