import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { SessionNameSkeleton } from "@/lib/screens/sessions/session-name-skeleton";
import {
  SERVICE_SESSIONS_TABLE_CLASS,
  ServiceSessionsHead,
} from "./service-sessions-head";

const ROWS = [0, 1];

/**
 * The sessions that list a service while they load, in the table's own
 * card and head, each row a real row's shape: the name with its tile and
 * line, when it was last used, when it ends. The panel's loading screen
 * and the list's own first read draw this one, so nothing moves between
 * them. Hidden from a screen reader: the caller says it is loading.
 */
export const ServiceSessionsTableSkeleton = () => (
  <div aria-hidden="true" className={SERVICE_SESSIONS_TABLE_CLASS}>
    <Table>
      <ServiceSessionsHead />
      <TableBody>
        {ROWS.map((row) => (
          <TableRow key={row}>
            <TableCell>
              <SessionNameSkeleton />
            </TableCell>
            <TableCell className="hidden sm:table-cell">
              <Skeleton className="h-4 w-20" />
            </TableCell>
            <TableCell>
              <Skeleton className="ml-auto h-4 w-20" />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  </div>
);
