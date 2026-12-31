import { TableHead, TableHeader, TableRow } from "@onecli/ui/components/table";

export interface ActivityTableHeaderProps {
  /** False on an agent's own tab, where every row is that agent's. */
  showSession: boolean;
  /** A narrow place: no Method and no Latency column. */
  compact?: boolean;
}

/**
 * The request log's column names, and with them its column widths: the
 * log and its skeleton draw this same header, so the first page lands
 * where its skeleton stood. Every column but Endpoint has its own width
 * (a session's name too long for it is cut short), and
 * Endpoint takes what is left, never under 12rem: a long path is cut
 * short there instead of pushing Status and Latency out of view. Result
 * is its own column, wide enough for the widest one ("Asked for
 * approval"): a badge where the gateway stepped in, "Allowed" in quiet
 * words where the policy let the request through.
 *
 * A narrow log (a session's panel) has no Method and no Latency column,
 * so Endpoint has their room and a host is read whole: the method stands
 * before the path. Result keeps its width there too, so the columns stand
 * still from page to page, and from the loading rows to the real ones.
 */
export const ActivityTableHeader = ({
  showSession,
  compact = false,
}: ActivityTableHeaderProps) => (
  <TableHeader>
    <TableRow className="hover:bg-transparent">
      <TableHead className="w-20">Time</TableHead>
      {showSession ? (
        <TableHead className="w-36 xl:w-44">Session</TableHead>
      ) : null}
      {compact ? null : <TableHead className="w-24">Method</TableHead>}
      <TableHead className="min-w-48">Endpoint</TableHead>
      <TableHead className="w-16">Status</TableHead>
      <TableHead className="w-40">Result</TableHead>
      {compact ? null : (
        <TableHead className="w-20 text-right">Latency</TableHead>
      )}
    </TableRow>
  </TableHeader>
);
