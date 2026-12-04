import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { ActivityTableHeader } from "./activity-table-header";

export interface ActivityTableSkeletonProps {
  /** False on a vault's own tab, as the log draws it there. */
  showVault?: boolean;
  /** False on an agent's own tab, as the log draws it there. */
  showAgent?: boolean;
}

const ROWS = [0, 1, 2, 3, 4, 5, 6, 7];

/**
 * The request log while its first page loads: the log's own column names
 * over rows of its shape (the time, the agent, the vault, the method
 * badge, the host over the path, the provider's mark and name, the status
 * and the latency), each the height of a real row. The page's loading
 * screen and the log draw this same one, so nothing moves between them.
 * Hidden from screen readers: the caller says it is loading.
 */
export const ActivityTableSkeleton = ({
  showVault = true,
  showAgent = true,
}: ActivityTableSkeletonProps) => (
  <div aria-hidden="true" className="bg-card overflow-hidden rounded-lg border">
    <Table>
      <ActivityTableHeader showVault={showVault} showAgent={showAgent} />
      <TableBody>
        {ROWS.map((row) => (
          <TableRow key={row} className="hover:bg-transparent">
            <TableCell>
              <Skeleton className="h-3 w-12" />
            </TableCell>
            {showAgent ? (
              <TableCell>
                <Skeleton className="h-4 w-24" />
              </TableCell>
            ) : null}
            {showVault ? (
              <TableCell className="hidden xl:table-cell">
                <Skeleton className="h-4 w-20" />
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
            <TableCell>
              <div className="flex items-center gap-1.5">
                <Skeleton className="size-3.5 shrink-0" />
                <Skeleton className="h-4 w-20" />
              </div>
            </TableCell>
            <TableCell>
              <Skeleton className="h-3 w-8" />
            </TableCell>
            <TableCell>
              <Skeleton className="ml-auto h-3 w-10" />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  </div>
);
