import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { KeysTableHeader } from "./keys-table-header";

const SKELETON_ROWS = [0, 1, 2];

/** The keys table while the first answer is on its way: its card, its
 *  columns and three rows. No client code, so a server `loading.tsx` can
 *  draw it too. */
export const KeysTableSkeleton = () => (
  <div className="bg-card overflow-hidden rounded-lg border" aria-busy="true">
    <Table>
      <KeysTableHeader />
      <TableBody>
        {SKELETON_ROWS.map((row) => (
          <TableRow key={row}>
            <TableCell colSpan={6}>
              <Skeleton className="h-5 w-full" />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
    <span className="sr-only">Loading your API keys</span>
  </div>
);
