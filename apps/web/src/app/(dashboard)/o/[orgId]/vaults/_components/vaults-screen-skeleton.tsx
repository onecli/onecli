import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";

/**
 * Vaults while the page loads, shaped like `VaultsScreen`: its real title
 * (it never changes), New vault, the search and view toggle, and the grid
 * of cards it opens on, each with its tile, name, counts and members
 * footer.
 */
export const VaultsScreenSkeleton = () => (
  <ScreenSkeleton label="Loading vaults">
    <PageHeader
      title="Vaults"
      action={<Skeleton className="h-9 w-28 rounded-md" />}
    />
    <div className="flex items-center justify-between gap-3">
      <Skeleton className="h-9 w-full rounded-md sm:max-w-xs" />
      <Skeleton className="h-9 w-[72px] shrink-0 rounded-md" />
    </div>
    <ul
      aria-hidden="true"
      className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
    >
      {[0, 1, 2, 3].map((card) => (
        <li key={card} className="bg-card flex flex-col rounded-lg border p-4">
          <Skeleton className="size-12 rounded-lg" />
          <div className="mt-4 flex flex-col gap-1.5">
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-4 w-24" />
          </div>
          {/* The members footer: faces, then when it was last used. */}
          <div className="border-border-soft mt-4 flex min-h-11 items-center justify-between gap-3 border-t pt-3">
            <div className="flex">
              {[0, 1, 2].map((face) => (
                <Skeleton
                  key={face}
                  className="ring-card size-8 rounded-full ring-2 not-first:-ml-2"
                />
              ))}
            </div>
            <Skeleton className="h-4 w-20" />
          </div>
        </li>
      ))}
    </ul>
  </ScreenSkeleton>
);
