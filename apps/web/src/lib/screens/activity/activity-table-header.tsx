import { TableHead, TableHeader, TableRow } from "@onecli/ui/components/table";

export interface ActivityTableHeaderProps {
  /** False on an agent's own tab, where every row is that agent's. */
  showSession: boolean;
}

/**
 * The request log's column names, and with them its column widths: the
 * log and its skeleton draw this same header, so the first page lands
 * where its skeleton stood. Every column but Endpoint has its own width
 * (a session or a provider too long for it is cut short), and
 * Endpoint takes what is left, never under 9rem: a long path is cut
 * short there instead of pushing Status and Latency out of view. The
 * widths fit a 1280px screen, even beside the widest status ("Asked for
 * approval").
 */
export const ActivityTableHeader = ({
  showSession,
}: ActivityTableHeaderProps) => (
  <TableHeader>
    <TableRow className="hover:bg-transparent">
      <TableHead className="w-20">Time</TableHead>
      {showSession ? <TableHead className="w-36">Session</TableHead> : null}
      <TableHead className="w-24">Method</TableHead>
      <TableHead className="min-w-36">Endpoint</TableHead>
      <TableHead className="w-40 min-w-40">Provider</TableHead>
      <TableHead className="w-20">Status</TableHead>
      <TableHead className="w-20 text-right">Latency</TableHead>
    </TableRow>
  </TableHeader>
);
