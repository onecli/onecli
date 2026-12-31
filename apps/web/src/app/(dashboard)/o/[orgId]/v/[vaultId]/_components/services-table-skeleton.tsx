import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { PermissionAccessSkeleton } from "@/lib/screens/services/permission-access-skeleton";
import { ServiceNameSkeleton } from "@/lib/screens/services/service-name-skeleton";
import { serviceKindTab, type ServiceKindFilter } from "./service-kind-words";
import { ServicesSectionRow } from "./services-section-row";
import { SERVICES_TABLE_CLASS, ServicesTableHead } from "./services-table-head";

const SKELETON_ROWS = [0, 1, 2, 3];

export interface ServicesTableSkeletonProps {
  /** The tab that is open, or null for All. */
  kind: ServiceKindFilter;
}

/**
 * The services table while its rows load, in a real row's shape: tile,
 * name over its subtitle, the host chip, Read and Write, Manage and the
 * menu. On All a label's row comes first, as over a vault's LLM keys: the
 * rows of a vault that also holds other services land where these stood.
 * The page's loading state and the table's own first read draw this one.
 * Silent for a screen reader: what draws it says what is loading.
 */
export const ServicesTableSkeleton = ({ kind }: ServicesTableSkeletonProps) => (
  <div className={SERVICES_TABLE_CLASS} aria-hidden="true">
    <Table>
      <ServicesTableHead column={serviceKindTab(kind).column} />
      <TableBody>
        {kind === null ? (
          <ServicesSectionRow label={<Skeleton className="h-3 w-14" />} />
        ) : null}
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
