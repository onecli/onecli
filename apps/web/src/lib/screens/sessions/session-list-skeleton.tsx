import { Skeleton } from "@onecli/ui/components/skeleton";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import {
  SESSION_LIST_TABS,
  SESSION_LIST_TAB_WORDS,
  type SessionListTab,
} from "./session-words";
import { sessionsTableActions } from "./sessions-table-head";
import { SessionsTableSkeleton } from "./sessions-table-skeleton";

export interface SessionListSkeletonProps {
  /** The tab the list opens on (`?status=`). Unset: All sessions. */
  state?: SessionListTab;
  /** Whether a session that is over offers Start again, as on a vault's
   *  own list. */
  canStartAgain?: boolean;
  /** The shape of what the page draws beside the search (`SessionList`'s
   *  `toolbarEnd`). */
  toolbarEnd?: React.ReactNode;
}

/**
 * `SessionList` while it loads: the All | Active bar with its marker under
 * the open tab, the search with what the page draws beside it, then the
 * table's own skeleton with the table's last column. The loading screen of
 * each page that holds a list draws it, so the list lands where its
 * skeleton stood. Hidden from a screen reader: the page's skeleton says it
 * is loading.
 */
export const SessionListSkeleton = ({
  state = "all",
  canStartAgain = false,
  toolbarEnd,
}: SessionListSkeletonProps) => (
  <div className="flex flex-col gap-4">
    <SlidingBarSkeleton
      labels={SESSION_LIST_TABS.map((tab) => SESSION_LIST_TAB_WORDS[tab])}
      current={SESSION_LIST_TABS.indexOf(state)}
      className="w-full"
    />
    <div
      aria-hidden="true"
      className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
    >
      {/* As the list's own: the search takes the room the page's button
          leaves it, up to its own width. */}
      <div className="sm:flex-1">
        <Skeleton className="h-9 w-full sm:max-w-xs" />
      </div>
      {toolbarEnd}
    </div>
    <SessionsTableSkeleton
      actions={sessionsTableActions({ canStartAgain, state })}
    />
  </div>
);
