import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { ServiceNameSkeleton } from "@/lib/screens/services/service-name-skeleton";
import {
  SERVICES_TABLE_CLASS,
  ServicesTableHead,
  type ServicesTableHeadProps,
} from "./services-table-head";

const SKELETON_ROWS = [0, 1, 2, 3];

/**
 * The services table while its rows load, in a real row's shape: tile,
 * name over its subtitle, the host chip, Manage, the menu. The page's loading state
 * and the table's own first read draw this one. Silent for a screen
 * reader: what draws it says what is loading.
 */
export const ServicesTableSkeleton = ({ column }: ServicesTableHeadProps) => (
  <div className={SERVICES_TABLE_CLASS} aria-hidden="true">
    <Table>
      <ServicesTableHead column={column} />
      <TableBody>
        {SKELETON_ROWS.map((row) => (
          <TableRow key={row} aria-hidden="true">
            <TableCell>
              <ServiceNameSkeleton />
            </TableCell>
            <TableCell className="hidden md:table-cell">
              <Skeleton className="h-5 w-32 rounded-none" />
            </TableCell>
            <TableCell className="text-right">
              <Skeleton className="ml-auto h-8 w-24" />
            </TableCell>
            <TableCell className="py-1 text-right">
              <Skeleton className="ml-auto size-7" />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  </div>
);
