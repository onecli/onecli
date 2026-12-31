import { Skeleton } from "@onecli/ui/components/skeleton";
import { VAULTS_GRID_CLASS } from "./vault-grid-classes";

const CARDS = [0, 1, 2, 3];

/**
 * The vaults' grid while it loads: cards shaped like `VaultCard`, each with
 * its tile, name, counts and members footer. The page's skeleton and the
 * grid's own wait draw this same picture.
 */
export const VaultsGridSkeleton = () => (
  <ul aria-hidden="true" className={VAULTS_GRID_CLASS}>
    {CARDS.map((card) => (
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
);
