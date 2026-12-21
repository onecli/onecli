import { TableHead, TableHeader, TableRow } from "@onecli/ui/components/table";

/** The keys table's columns, shared by the table and its skeleton. On a
 *  narrow screen the days give way. */
export const KeysTableHeader = () => (
  <TableHeader>
    <TableRow>
      <TableHead>Name</TableHead>
      <TableHead className="w-40">Permissions</TableHead>
      <TableHead className="hidden w-32 md:table-cell">Created</TableHead>
      <TableHead className="hidden w-32 lg:table-cell">Last used</TableHead>
      <TableHead className="hidden w-36 sm:table-cell">Expires</TableHead>
      <TableHead className="w-24">
        <span className="sr-only">Actions</span>
      </TableHead>
    </TableRow>
  </TableHeader>
);
