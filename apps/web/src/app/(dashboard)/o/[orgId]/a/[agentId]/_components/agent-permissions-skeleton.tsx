import { Skeleton } from "@onecli/ui/components/skeleton";
import { ItemNameSkeleton } from "@/lib/screens/items/item-name-skeleton";

/** A row of the list, loaded or loading: the item, its permission chip
 *  (from a phone's width up) and Manage. One grid, so both keep one shape. */
export const PERMISSION_ROW_GRID =
  "grid grid-cols-[1fr_auto] items-center gap-3 px-4 py-3 sm:grid-cols-[1fr_auto_auto]";

const ROWS = [0, 1, 2];

/**
 * What an agent may use, while it loads: the list's card, with rows of a
 * real row's shape and height (the item's tile and name over its
 * subtitle, the permission chip, Manage). The agent page's skeleton and
 * the list draw this one, so nothing moves between them. Hidden from
 * screen readers: the caller says it is loading.
 */
export const AgentPermissionsSkeleton = () => (
  <div
    aria-hidden="true"
    className="bg-card divide-border-soft divide-y rounded-lg border"
  >
    {ROWS.map((row) => (
      <div key={row} className={PERMISSION_ROW_GRID}>
        <ItemNameSkeleton />
        <Skeleton className="hidden h-5 w-28 sm:block" />
        <Skeleton className="h-4 w-16" />
      </div>
    ))}
  </div>
);
