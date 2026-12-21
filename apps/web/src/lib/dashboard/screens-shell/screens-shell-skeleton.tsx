import { Skeleton } from "@onecli/ui/components/skeleton";
import { SectionSkeleton } from "@/lib/dashboard/shell/section-skeleton";
import { ScreensSidebarSkeleton } from "./screens-sidebar-skeleton";

/**
 * The shell before it can draw itself (sign-in resolving, the session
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
    <ScreensSidebarSkeleton />
    <div className="bg-background flex min-w-0 flex-1 flex-col">
      {/* The toggle's own place in the top bar, so it lands where this
          sat. */}
      <div className="flex h-12 shrink-0 items-center border-b px-4">
        <Skeleton className="-ml-2 size-7" />
      </div>
      <div className="mx-auto w-full max-w-6xl min-w-0 p-4 sm:p-6">{body}</div>
    </div>
  </div>
);
