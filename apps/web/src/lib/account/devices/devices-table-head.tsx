import { TableHead, TableHeader, TableRow } from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";

/** Each optional column shows from this table width up. */
export const DEVICE_COLUMNS_SHOWN = {
  organization: "hidden @lg:table-cell",
  lastUsed: "hidden @2xl:table-cell",
  expires: "hidden @3xl:table-cell",
} as const;

/** The devices table's head, shared by the card and its skeleton. */
export const DevicesTableHead = () => (
  <TableHeader>
    <TableRow>
      <TableHead>Device</TableHead>
      <TableHead className={cn("w-40", DEVICE_COLUMNS_SHOWN.organization)}>
        Organization
      </TableHead>
      <TableHead className={cn("w-32", DEVICE_COLUMNS_SHOWN.lastUsed)}>
        Last used
      </TableHead>
      <TableHead className={cn("w-32", DEVICE_COLUMNS_SHOWN.expires)}>
        Key expires
      </TableHead>
      <TableHead className="w-28">Status</TableHead>
      <TableHead className="w-44">
        <span className="sr-only">Actions</span>
      </TableHead>
    </TableRow>
  </TableHeader>
);
