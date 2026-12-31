import { TableHead, TableHeader, TableRow } from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";

/**
 * The width of the table (its `@container`) each optional column shows
 * from. Not the screen's: beside an open sidebar a tablet's table is
 * narrower than a phone's. On a phone the name keeps the room: it, the
 * status and the action stay.
 */
export const SESSIONS_SHOWN = {
  expires: "hidden @md:table-cell",
  services: "hidden @lg:table-cell",
  requests: "hidden @2xl:table-cell",
  lastUsed: "hidden @3xl:table-cell",
  created: "hidden @4xl:table-cell",
} as const;

/**
 * The sessions table's column names, and with them its column widths: the
 * table and its skeleton draw this same header, so the rows land where
 * the skeleton stood. The last column is every row's menu.
 */
export const SessionsTableHead = () => (
  <TableHeader>
    <TableRow>
      <TableHead>Session</TableHead>
      {/* Room for four icons, the most a row shows. */}
      <TableHead className={cn("w-32", SESSIONS_SHOWN.services)}>
        Services
      </TableHead>
      <TableHead className={cn("w-20", SESSIONS_SHOWN.requests)}>
        Requests
      </TableHead>
      <TableHead className={cn("w-32", SESSIONS_SHOWN.created)}>
        Created
      </TableHead>
      <TableHead className={cn("w-32", SESSIONS_SHOWN.expires)}>
        Expires
      </TableHead>
      <TableHead className={cn("w-36", SESSIONS_SHOWN.lastUsed)}>
        Last used
      </TableHead>
      <TableHead className="w-24">Status</TableHead>
      <TableHead className="w-12">
        <span className="sr-only">Actions</span>
      </TableHead>
    </TableRow>
  </TableHeader>
);
