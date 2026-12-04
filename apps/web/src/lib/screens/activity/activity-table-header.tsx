import { TableHead, TableHeader, TableRow } from "@onecli/ui/components/table";

export interface ActivityTableHeaderProps {
  /** False on a vault's own tab, where every row is that vault's. */
  showVault: boolean;
  /** False on an agent's own tab, where every row is that agent's. */
  showAgent: boolean;
}

/**
 * The request log's column names, and with them its column widths: the
 * log and its skeleton draw this same header, so the first page lands
 * where its skeleton stood. Every column but Endpoint has its own width
 * (an agent, a vault or a provider too long for it is cut short), and
 * Endpoint takes what is left, never under 9rem: a long path is cut
 * short there instead of pushing Status and Latency out of view. The
 * widths fit a 1280px screen with the vault shown, even beside the widest
 * status ("Asked for approval").
 */
export const ActivityTableHeader = ({
  showVault,
  showAgent,
}: ActivityTableHeaderProps) => (
  <TableHeader>
    <TableRow className="hover:bg-transparent">
      <TableHead className="w-20">Time</TableHead>
      {showAgent ? <TableHead className="w-36">Agent</TableHead> : null}
      {showVault ? (
        <TableHead className="hidden w-28 xl:table-cell">Vault</TableHead>
      ) : null}
      <TableHead className="w-24">Method</TableHead>
      <TableHead className="min-w-36">Endpoint</TableHead>
      <TableHead className="w-40 min-w-40">Provider</TableHead>
      <TableHead className="w-20">Status</TableHead>
      <TableHead className="w-20 text-right">Latency</TableHead>
    </TableRow>
  </TableHeader>
);
