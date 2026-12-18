import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { SessionNameSkeleton } from "./session-name-skeleton";
import {
  SESSIONS_SHOWN,
  SessionsTableHead,
  type SessionsTableActions,
} from "./sessions-table-head";

const ROWS = [0, 1, 2, 3];

/**
 * The sessions table while its first page loads, in the table's own card
 * and header, each row a real row's shape: the name with its tile and
 * line, the columns' words, the action. The page's loading screen and the
 * table draw this same one, so nothing moves between them. Hidden from a
 * screen reader: the caller says it is loading.
 */
export const SessionsTableSkeleton = ({
  actions,
}: {
  actions: SessionsTableActions;
}) => (
  <div
    aria-hidden="true"
    className="bg-card @container overflow-hidden rounded-lg border"
  >
    <Table>
      <SessionsTableHead actions={actions} />
      <TableBody>
        {ROWS.map((row) => (
          <TableRow key={row} className="hover:bg-transparent">
            <TableCell>
              <SessionNameSkeleton />
            </TableCell>
            <TableCell className={SESSIONS_SHOWN.services}>
              <Skeleton className="h-4 w-16" />
            </TableCell>
            <TableCell className={SESSIONS_SHOWN.created}>
              <Skeleton className="h-4 w-20" />
            </TableCell>
            <TableCell className={SESSIONS_SHOWN.expires}>
              <Skeleton className="h-4 w-20" />
            </TableCell>
            <TableCell className={SESSIONS_SHOWN.lastUsed}>
              <Skeleton className="h-4 w-20" />
            </TableCell>
            <TableCell>
              <Skeleton className="h-5 w-14" />
            </TableCell>
            {actions === "none" ? null : (
              <TableCell className="py-1 text-right">
                <Skeleton className="ml-auto size-8" />
              </TableCell>
            )}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  </div>
);
