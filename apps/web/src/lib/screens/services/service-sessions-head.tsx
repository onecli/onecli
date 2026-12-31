import { TableHead, TableHeader, TableRow } from "@onecli/ui/components/table";

/** The card the sessions that list a service are drawn in, loading or not. */
export const SERVICE_SESSIONS_TABLE_CLASS =
  "bg-card overflow-hidden rounded-lg border";

/**
 * The head of the sessions that list a service: the session, when it was
 * last used (from a tablet up) and when it ends. Its rows and their
 * loading stand-ins share it.
 */
export const ServiceSessionsHead = () => (
  <TableHeader>
    <TableRow>
      <TableHead>Session</TableHead>
      <TableHead className="hidden w-36 sm:table-cell">Last used</TableHead>
      <TableHead className="w-32 text-right">Ends</TableHead>
    </TableRow>
  </TableHeader>
);
