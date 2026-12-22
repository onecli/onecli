import { TableHead, TableHeader, TableRow } from "@onecli/ui/components/table";

/** The services table's card, shared with its loading stand-in. As wide
 *  as the kind bar and the page's title row, so their right edges meet. */
export const SERVICES_TABLE_CLASS =
  "bg-card w-full overflow-hidden rounded-lg border";

export interface ServicesTableHeadProps {
  /** The second column's word, as the open tab names it. */
  column: string;
}

/** The services table's header row: the same for its rows and its
 *  stand-in. The last column is every row's menu. */
export const ServicesTableHead = ({ column }: ServicesTableHeadProps) => (
  <TableHeader>
    <TableRow>
      <TableHead className="w-[46%]">Service</TableHead>
      <TableHead className="hidden md:table-cell">{column}</TableHead>
      <TableHead className="w-32 text-right sm:w-36">Permissions</TableHead>
      <TableHead className="w-12">
        <span className="sr-only">Actions</span>
      </TableHead>
    </TableRow>
  </TableHeader>
);
