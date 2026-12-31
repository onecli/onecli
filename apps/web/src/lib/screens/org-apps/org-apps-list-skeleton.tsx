import { Skeleton } from "@onecli/ui/components/skeleton";

const ROWS = [0, 1, 2, 3];

/** The apps while they load: rows as tall as `OrgAppRow`'s. The tab's
 *  first read and its skeleton draw this same picture. */
export const OrgAppsListSkeleton = () => (
  <div
    aria-hidden="true"
    className="bg-card divide-y overflow-hidden rounded-lg border"
  >
    {ROWS.map((row) => (
      <div key={row} className="px-4 py-3">
        <Skeleton className="h-8 w-full" />
      </div>
    ))}
  </div>
);
