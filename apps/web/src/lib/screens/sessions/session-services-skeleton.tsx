import { Skeleton } from "@onecli/ui/components/skeleton";
import { ServiceNameSkeleton } from "@/lib/screens/services/service-name-skeleton";

/** A row of the list, loaded or loading: the service, its permission chip
 *  (from a phone's width up) and its action. One grid, so both keep one
 *  shape. */
export const SESSION_SERVICE_ROW_GRID =
  "grid grid-cols-[1fr_auto] items-center gap-3 px-4 py-3 sm:grid-cols-[1fr_auto_auto]";

const ROWS = [0, 1, 2];

/**
 * What a session may use, while it loads: the list's card, with rows of a
 * real row's shape and height. The panel's Services tab draws it until
 * the session's own read answers, so nothing moves when the rows land.
 * Hidden from screen readers: the caller says it is loading.
 */
export const SessionServicesSkeleton = () => (
  <div
    aria-hidden="true"
    className="bg-card divide-border-soft divide-y rounded-lg border"
  >
    {ROWS.map((row) => (
      <div key={row} className={SESSION_SERVICE_ROW_GRID}>
        <ServiceNameSkeleton />
        <Skeleton className="hidden h-5 w-28 sm:block" />
        <Skeleton className="size-8 rounded-none" />
      </div>
    ))}
  </div>
);
