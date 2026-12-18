import { TableHead, TableHeader, TableRow } from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";

/**
 * The width of the table (its `@container`) each optional column shows
 * from. On a narrow screen the days give way, and the name, the expiry and
 * Revoke stay.
 */
export const AUTH_KEYS_SHOWN = {
  created: "hidden @2xl:table-cell",
  lastUsed: "hidden @lg:table-cell",
} as const;

export interface AuthKeysTableHeadProps {
  /** Whether each row offers Revoke, in a column of its own. */
  canRevoke: boolean;
}

/**
 * The auth keys table's column names, and with them its column widths:
 * the table and its skeleton draw this same header, so the rows land where
 * the skeleton stood.
 */
export const AuthKeysTableHead = ({ canRevoke }: AuthKeysTableHeadProps) => (
  <TableHeader>
    <TableRow>
      <TableHead>Name</TableHead>
      <TableHead className={cn("w-32", AUTH_KEYS_SHOWN.created)}>
        Created
      </TableHead>
      <TableHead className={cn("w-32", AUTH_KEYS_SHOWN.lastUsed)}>
        Last used
      </TableHead>
      <TableHead className="w-32">Expires</TableHead>
      {canRevoke ? (
        <TableHead className="w-24">
          <span className="sr-only">Actions</span>
        </TableHead>
      ) : null}
    </TableRow>
  </TableHeader>
);
