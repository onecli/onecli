import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { PermissionAccessSkeleton } from "@/lib/screens/services/permission-access-skeleton";
import { ServiceNameSkeleton } from "@/lib/screens/services/service-name-skeleton";
import {
  SERVICES_TABLE_CLASS,
  ServicesTableHead,
  type ServicesTableHeadProps,
} from "./services-table-head";

const SKELETON_ROWS = [0, 1, 2, 3];

/**
 * The services table while its rows load, in a real row's shape: tile,
 * name over its subtitle, the host chip, Read and Write, Manage and the
 * menu. The page's loading state and the table's own first read draw this
 * one. Silent for a screen reader: what draws it says what is loading.
 */
export const ServicesTableSkeleton = ({ column }: ServicesTableHeadProps) => (
  <div className={SERVICES_TABLE_CLASS} aria-hidden="true">
    <Table>
      <ServicesTableHead column={column} />
      <TableBody>
        {SKELETON_ROWS.map((row) => (
          <TableRow key={row} aria-hidden="true">
            {/* `max-w-0`, as in a row: the columns are laid out the same,
                so nothing moves sideways when the rows land. */}
            <TableCell className="max-w-0">
              <ServiceNameSkeleton />
            </TableCell>
            <TableCell className="hidden max-w-0 @2xl:table-cell">
              <Skeleton className="h-5 w-32 max-w-full" />
            </TableCell>
            <TableCell>
              <PermissionAccessSkeleton />
            </TableCell>
            <TableCell className="py-1">
              <div className="flex items-center justify-end gap-1">
                <Skeleton className="hidden h-8 w-21.5 @lg:block" />
                <Skeleton className="size-7" />
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  </div>
);
