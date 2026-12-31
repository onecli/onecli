import { TableHead, TableRow } from "@onecli/ui/components/table";

export interface ServicesSectionRowProps {
  /** What the rows under it are: "LLM keys". A bar while they load. */
  label: React.ReactNode;
}

/** The label over one part of the services table. It heads its `tbody`, so
 *  a screen reader says it with the rows under it. */
export const ServicesSectionRow = ({ label }: ServicesSectionRowProps) => (
  <TableRow className="bg-muted/50 hover:bg-muted/50">
    <TableHead scope="rowgroup" colSpan={4} className="h-8 text-xs">
      {label}
    </TableHead>
  </TableRow>
);
