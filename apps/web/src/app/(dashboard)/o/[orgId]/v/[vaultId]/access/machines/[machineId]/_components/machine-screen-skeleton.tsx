import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { AuthKeysTableSkeleton } from "@/lib/screens/machines/auth-keys-table-skeleton";
import { MACHINE_SECTION_WORDS } from "@/lib/screens/machines/machine-words";
import { SessionListSkeleton } from "@/lib/screens/sessions/session-list-skeleton";
import type { SessionListTab } from "@/lib/screens/sessions/session-words";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TrailSkeleton } from "@/lib/screens/skeletons/trail-skeleton";

/** The header's facts ("Connected by ... on ...", "Last used ..."), about as
 *  long as their words, so they wrap where the words do. */
const FACT_WIDTHS = ["w-60", "w-36"];

export interface MachineScreenSkeletonProps {
  /** The tab its agent sessions open on, where the address is known. */
  state?: SessionListTab;
}

/**
 * A machine while it loads, shaped like `MachineScreen`: the trail, the
 * tile, the name with its state, its description and facts, its two
 * buttons, then its auth keys and the agent sessions it started, each in
 * its section's own skeleton. The name and description lines are as tall
 * as the page's, whose edit buttons grow to a finger's size on a phone, so
 * the tile and the words land where they will stay. It draws what a
 * person who may change the machine sees: its buttons, New auth key and
 * Revoke.
 */
export const MachineScreenSkeleton = ({
  state,
}: MachineScreenSkeletonProps) => (
  <ScreenSkeleton label="Loading machine">
    <div className="flex flex-col gap-2">
      <TrailSkeleton />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 basis-72 flex-col gap-1.5">
          <div className="flex min-w-0 items-center gap-3 max-sm:min-h-11">
            <Skeleton className="size-9 shrink-0" />
            <Skeleton className="h-7 w-48 max-w-full" />
            <Skeleton className="h-5 w-14" />
          </div>
          <div className="flex h-7 items-center max-sm:h-11">
            <Skeleton className="h-5 w-64 max-w-full" />
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {FACT_WIDTHS.map((width, fact) => (
              <Skeleton key={fact} className={cn("h-5", width)} />
            ))}
          </div>
        </div>
        <div aria-hidden="true" className="flex shrink-0 items-center gap-2">
          <Skeleton className="h-8 w-20" />
          <Skeleton className="h-8 w-20" />
        </div>
      </div>
    </div>
    <section className="flex flex-col gap-3">
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-medium">
          {MACHINE_SECTION_WORDS.authKeys}
        </h2>
        <Skeleton aria-hidden="true" className="h-7 w-30" />
      </div>
      <AuthKeysTableSkeleton canRevoke />
    </section>
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-medium">
        {MACHINE_SECTION_WORDS.sessions}
      </h2>
      <SessionListSkeleton state={state} />
    </section>
  </ScreenSkeleton>
);
