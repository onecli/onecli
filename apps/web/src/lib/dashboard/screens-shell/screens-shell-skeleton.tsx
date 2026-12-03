import { Skeleton } from "@onecli/ui/components/skeleton";
import { SectionSkeleton } from "@/lib/dashboard/shell/section-skeleton";
import { SCREENS_NAV_IDS } from "./screens-nav";

/**
 * The 3.0 shell before it can draw itself (sign-in resolving, the session
 * check). The sidebar, top bar and page sit where the real ones will, so
 * only their contents fill in. `body` replaces the page's blocks (a `null`
 * leaves the panel empty, for a landing whose page is not known yet), and
 * `landing` marks that case for its tests.
 */
export const ScreensShellSkeleton = ({
  body = <SectionSkeleton />,
  landing = false,
}: {
  body?: React.ReactNode;
  landing?: boolean;
}) => (
  <div
    aria-busy="true"
    data-pending-landing={landing ? "" : undefined}
    className="flex min-h-svh w-full"
  >
    <span className="sr-only">Loading</span>
    <div className="bg-sidebar hidden w-64 shrink-0 flex-col gap-2 border-r p-2 md:flex">
      <Skeleton className="m-2 h-6 w-24" />
      <div className="flex flex-col gap-1 p-2">
        {/* One line per page row, so the rows land where these sat. */}
        {SCREENS_NAV_IDS.map((id) => (
          <Skeleton key={id} className="h-8 w-full" />
        ))}
      </div>
      <Skeleton className="mt-auto h-12 w-full" />
    </div>
    <div className="bg-background flex min-w-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center border-b px-4">
        <Skeleton className="size-7" />
      </div>
      <div className="mx-auto w-full max-w-6xl min-w-0 p-4 sm:p-6">{body}</div>
    </div>
  </div>
);
