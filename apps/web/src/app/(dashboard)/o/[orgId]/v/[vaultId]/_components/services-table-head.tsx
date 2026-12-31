import { TableHead, TableHeader, TableRow } from "@onecli/ui/components/table";

/** The services table's card, shared with its loading stand-in. As wide
 *  as the kind bar and the page's title row, so their right edges meet.
 *  Its columns follow the card's own width (a container query), not the
 *  screen's: the sidebar takes a third of a tablet. */
export const SERVICES_TABLE_CLASS =
  "bg-card @container w-full overflow-hidden rounded-lg border";

export interface ServicesTableHeadProps {
  /** The second column's word, as the open tab names it. */
  column: string;
}

/** The services table's header row: the same for its rows and its
 *  stand-in. The last column is every row's Manage and menu. The name has
 *  all the room the others leave, until the hosts join. */
export const ServicesTableHead = ({ column }: ServicesTableHeadProps) => (
  <TableHeader>
    <TableRow>
      <TableHead className="w-full @2xl:w-[40%]">Service</TableHead>
      <TableHead className="hidden @2xl:table-cell">{column}</TableHead>
      <TableHead className="w-24 @lg:w-40">Permissions</TableHead>
      <TableHead className="w-12 @lg:w-36">
        <span className="sr-only">Actions</span>
      </TableHead>
    </TableRow>
  </TableHeader>
);
