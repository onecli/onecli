import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { IDENTITY_SECTION_WORDS } from "@/lib/screens/identities/identity-words";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TableSkeleton } from "@/lib/screens/skeletons/table-skeleton";
import { TrailSkeleton } from "@/lib/screens/skeletons/trail-skeleton";

/** The header's facts, as short bars that wrap as the words do. */
const FACT_WIDTHS = ["w-32", "w-28"];

/** How many rows each section draws while it loads. */
const SECTIONS = [
  { title: IDENTITY_SECTION_WORDS.authKeys, rows: 2 },
  { title: IDENTITY_SECTION_WORDS.sessions, rows: 3 },
] as const;

/**
 * An identity while it loads, shaped like `IdentityScreen`: the trail, the
 * name with its state, its description and facts, its two buttons, then
 * its auth keys and the agent sessions it started.
 */
export const IdentityScreenSkeleton = () => (
  <ScreenSkeleton label="Loading identity">
    <div className="flex flex-col gap-2">
      <TrailSkeleton />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex min-w-0 items-center gap-3">
            <Skeleton className="h-7 w-48 max-w-full" />
            <Skeleton className="h-5 w-14" />
          </div>
          <Skeleton className="h-5 w-64 max-w-full" />
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {FACT_WIDTHS.map((width, fact) => (
              <Skeleton key={fact} className={cn("h-5", width)} />
            ))}
          </div>
        </div>
        <div aria-hidden="true" className="flex shrink-0 items-center gap-2">
          <Skeleton className="h-9 w-20" />
          <Skeleton className="h-9 w-20" />
        </div>
      </div>
    </div>
    {SECTIONS.map(({ title, rows }) => (
      <section key={title} className="flex flex-col gap-3">
        <h2 className="text-base font-medium">{title}</h2>
        <TableSkeleton rows={rows} />
      </section>
    ))}
  </ScreenSkeleton>
);
