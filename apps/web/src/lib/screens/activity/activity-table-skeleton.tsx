import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";
import { SERVICE_TILE_SIZES } from "@/lib/screens/services/service-tile";
import { ActivityTableHeader } from "./activity-table-header";
import { endpointSizes } from "./endpoint-sizes";

export interface ActivityTableSkeletonProps {
  /** False on an agent's own tab, as the log draws it there. */
  showSession?: boolean;
  /** As the log draws it in a narrow place. */
  compact?: boolean;
  /** True where the rows are of several vaults: each names its own, under
   *  its session. */
  vaultNames?: boolean;
  /** How many rows to draw: a log page's eight, or fewer where a page
   *  lists fewer. */
  rows?: number;
}

/**
 * The request log while its first page loads: the log's own column names
 * over rows of its shape (the time, the session after its picture, over
 * its vault in a log of several, the method badge, the service's mark
 * beside the host over the path, the status, the result and the latency),
 * each the height of a real row. A narrow log's (`compact`) draws that
 * log's columns, and its smaller mark and host. The page's loading screen
 * and the log draw this same one, so nothing moves between them.
 * Hidden from screen readers: the caller says it is loading.
 */
export const ActivityTableSkeleton = ({
  showSession = true,
  compact = false,
  vaultNames = false,
  rows = 8,
}: ActivityTableSkeletonProps) => {
  const endpoint = endpointSizes(compact);
  return (
    <div
      aria-hidden="true"
      className="bg-card overflow-hidden rounded-lg border"
    >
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
                  <div className="flex items-center gap-2">
                    <Skeleton className="hidden size-6 shrink-0 sm:block" />
                    {/* The name's bar fills the room a real name has, so
                        the column is as wide as the log's. */}
                    <div className="flex flex-col gap-1.5">
                      <Skeleton className="h-4 w-30 sm:w-22" />
                      {vaultNames ? <Skeleton className="h-3 w-16" /> : null}
                    </div>
                  </div>
                </TableCell>
              ) : null}
              {compact ? null : (
                <TableCell>
                  <Skeleton className="h-5 w-11" />
                </TableCell>
              )}
              <TableCell>
                <div className={cn("flex items-center", endpoint.gap)}>
                  <Skeleton
                    className={cn(
                      "shrink-0",
                      SERVICE_TILE_SIZES[endpoint.mark].tile,
                    )}
                  />
                  <div
                    className={cn(
                      "flex flex-col justify-center gap-1.5",
                      endpoint.lines,
                    )}
                  >
                    <Skeleton className="h-4 w-28" />
                    <Skeleton className="h-3 w-20" />
                  </div>
                </div>
              </TableCell>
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
};
