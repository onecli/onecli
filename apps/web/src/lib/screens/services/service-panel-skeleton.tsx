import { SheetHeader } from "@onecli/ui/components/sheet";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import { SERVICE_PANEL_TABS } from "@/lib/navigation";
import { SERVICE_PANEL_TAB_WORDS } from "./service-panel-place";
import { ServiceSessionsTableSkeleton } from "./service-sessions-table-skeleton";

// A key's lines under its Value: Works on, Sent as, Vault, Added and Last
// used.
const FACT_ROWS = [0, 1, 2, 3, 4];

/** As `Fact` lays out a term and its value. */
const FACT_ROW =
  "grid gap-1 py-3 sm:grid-cols-[8rem_1fr] sm:items-center sm:gap-4";
/** A line of text's height, with its placeholder in the middle. */
const LINE = "flex h-5 items-center";

/**
 * A service's panel while its first read is on its way, shaped like the
 * panel: the tile, the name and its tags with the menu, the two tabs, then
 * the first tab's facts as a key's (its Value with Replace, then its
 * lines, each the height of its text) and the agent sessions that list
 * the service. Hidden from a screen reader: the caller says it is
 * loading.
 */
export const ServicePanelSkeleton = () => (
  <div aria-hidden="true">
    <SheetHeader className="gap-3 pr-12">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <Skeleton className="size-10 shrink-0 rounded-lg" />
          <Skeleton className="h-6 w-48 max-w-full" />
          <Skeleton className="h-5 w-16" />
        </div>
        <Skeleton className="size-8 rounded-md" />
      </div>
    </SheetHeader>
    <div className="px-4">
      <SlidingBarSkeleton
        labels={SERVICE_PANEL_TABS.map((tab) => SERVICE_PANEL_TAB_WORDS[tab])}
      />
    </div>
    <div className="flex flex-col gap-6 p-4">
      <div className="divide-border-soft border-border-soft w-full divide-y border-y">
        <div className={FACT_ROW}>
          <span className={LINE}>
            <Skeleton className="h-4 w-12" />
          </span>
          <div className="flex items-center justify-between gap-3">
            <Skeleton className="h-4 w-56 max-w-full" />
            <Skeleton className="h-7 w-[70px] shrink-0" />
          </div>
        </div>
        {FACT_ROWS.map((row) => (
          <div key={row} className={FACT_ROW}>
            <span className={LINE}>
              <Skeleton className="h-4 w-16" />
            </span>
            <span className={LINE}>
              <Skeleton className="h-4 w-48 max-w-full" />
            </span>
          </div>
        ))}
      </div>
      {/* As `ServiceSessions` draws itself while its sessions load. */}
      <div className="flex w-full flex-col gap-2">
        <span className={LINE}>
          <Skeleton className="h-4 w-44" />
        </span>
        <ServiceSessionsTableSkeleton />
      </div>
    </div>
  </div>
);
