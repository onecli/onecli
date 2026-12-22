import { Skeleton } from "@onecli/ui/components/skeleton";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import { TabsActionRowSkeleton } from "@/lib/components/tabs-action-row-skeleton";
import {
  SESSION_LIST_TABS,
  SESSION_LIST_TAB_WORDS,
  type SessionListTab,
} from "./session-words";
import { SessionsTableSkeleton } from "./sessions-table-skeleton";

export interface SessionListSkeletonProps {
  /** The tab the list opens on (`?status=`). Unset: All sessions. */
  state?: SessionListTab;
  /** The shape of what the page draws at the end of the tabs' line
   *  (`SessionList`'s `toolbarEnd`). */
  toolbarEnd?: React.ReactNode;
}

/**
 * `SessionList` while it loads: one line with the All | Active bar (its
 * marker under the open tab), the search past a separator and what the
 * page draws at the line's end, then the table's own skeleton. The loading screen of
 * each page that holds a list draws it, so the list lands where its
 * skeleton stood. Hidden from a screen reader: the page's skeleton says it
 * is loading.
 */
export const SessionListSkeleton = ({
  state = "all",
  toolbarEnd,
}: SessionListSkeletonProps) => (
  <div className="flex flex-col gap-4">
    <TabsActionRowSkeleton
      tabs={
        <SlidingBarSkeleton
          labels={SESSION_LIST_TABS.map((tab) => SESSION_LIST_TAB_WORDS[tab])}
          current={SESSION_LIST_TABS.indexOf(state)}
          className="w-full"
        />
      }
      beside={<Skeleton className="h-8 w-full sm:w-72" />}
    >
      {toolbarEnd}
    </TabsActionRowSkeleton>
    <SessionsTableSkeleton />
  </div>
);
