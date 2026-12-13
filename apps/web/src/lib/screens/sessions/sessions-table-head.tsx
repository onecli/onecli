import { TableHead, TableHeader, TableRow } from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { isNotOver, type SessionListTab } from "./session-words";

/**
 * The width of the table (its `@container`) each optional column shows
 * from. Not the screen's: beside an open sidebar a tablet's table is
 * narrower than a phone's. On a phone the name keeps the room: it, the
 * status and the action stay.
 */
export const SESSIONS_SHOWN = {
  expires: "hidden @md:table-cell",
  services: "hidden @lg:table-cell",
  lastUsed: "hidden @2xl:table-cell",
  created: "hidden @4xl:table-cell",
} as const;

/** What the last column holds: nothing, a live row's menu, or, where the
 *  list can start a session again, Start again on a row that is over. */
export type SessionsTableActions = "none" | "menu" | "startAgain";

/**
 * What the last column holds. A row that is not over has its menu, and one
 * that is over has Start again or nothing: a list that can start none,
 * with no live row, has no last column. The table and every skeleton of it
 * ask this one, so the column is in both or in neither.
 */
export const sessionsTableActions = ({
  canStartAgain,
  state,
  sessions,
}: {
  /** Whether a row that is over offers Start again: a vault's own list. */
  canStartAgain: boolean;
  /** The list's tab. */
  state: SessionListTab;
  /** The rows, or `undefined` while the first answer is on its way. */
  sessions?: readonly Pick<AgentSessionSummary, "status">[];
}): SessionsTableActions => {
  if (canStartAgain) return "startAgain";
  return state === "live" || (sessions?.some(isNotOver) ?? false)
    ? "menu"
    : "none";
};

/**
 * The sessions table's column names, and with them its column widths: the
 * table and its skeleton draw this same header, so the rows land where
 * the skeleton stood. The last column is as wide on every tab, so no
 * column moves between them.
 */
export const SessionsTableHead = ({
  actions,
}: {
  actions: SessionsTableActions;
}) => (
  <TableHeader>
    <TableRow>
      <TableHead>Session</TableHead>
      <TableHead className={cn("w-28", SESSIONS_SHOWN.services)}>
        Services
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
      {actions === "none" ? null : (
        // Room for Start again's words wherever a row can show it, and on
        // a phone for its icon button (wider than a live row's menu).
        <TableHead
          className={actions === "startAgain" ? "w-16 @5xl:w-36" : "w-12"}
        >
          <span className="sr-only">Actions</span>
        </TableHead>
      )}
    </TableRow>
  </TableHeader>
);
