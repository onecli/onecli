import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { ActivityTableHeader } from "./activity-table-header";

export interface ActivityTableSkeletonProps {
  /** False on an agent's own tab, as the log draws it there. */
  showSession?: boolean;
  /** As the log draws it in a narrow place. */
  compact?: boolean;
  /** How many rows to draw: a log page's eight, or fewer where a page
   *  lists fewer. */
  rows?: number;
}

/**
 * The request log while its first page loads: the log's own column names
 * over rows of its shape (the time, the session, the method
 * badge, the host over the path, the provider's mark and name, the status,
 * the result and the latency), each the height of a real row. The page's
 * loading screen and the log draw this same one, so nothing moves between
 * them.
 * Hidden from screen readers: the caller says it is loading.
 */
export const ActivityTableSkeleton = ({
  showSession = true,
  compact = false,
  rows = 8,
}: ActivityTableSkeletonProps) => (
  <div aria-hidden="true" className="bg-card overflow-hidden rounded-lg border">
    <Table>
      <ActivityTableHeader showSession={showSession} compact={compact} />
      <TableBody>
        {Array.from({ length: rows }, (_, row) => (
          <TableRow key={row} className="hover:bg-transparent">
            <TableCell>
              <Skeleton className="h-3 w-12" />
            </TableCell>
            {showSession ? (
              <TableCell>
                <Skeleton className="h-4 w-24" />
              </TableCell>
            ) : null}
            <TableCell>
              <Skeleton className="h-5 w-11" />
            </TableCell>
            <TableCell>
              <div className="flex h-10 flex-col justify-center gap-1.5">
                <Skeleton className="h-4 w-28" />
                <Skeleton className="h-3 w-20" />
              </div>
            </TableCell>
            {compact ? null : (
              <TableCell>
                <div className="flex items-center gap-1.5">
                  <Skeleton className="size-3.5 shrink-0" />
                  <Skeleton className="h-4 w-20" />
                </div>
              </TableCell>
            )}
            <TableCell>
              <Skeleton className="h-3 w-8" />
            </TableCell>
            <TableCell>
              <Skeleton className="h-3 w-14" />
            </TableCell>
            {compact ? null : (
              <TableCell>
                <Skeleton className="ml-auto h-3 w-10" />
              </TableCell>
            )}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  </div>
);
