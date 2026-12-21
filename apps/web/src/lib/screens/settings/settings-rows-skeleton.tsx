import { Skeleton } from "@onecli/ui/components/skeleton";

const ROWS = [0, 1, 2];

/** A Settings tab's list or cards while they load: three rows, as
 *  `SectionSkeleton` draws them. */
export const SettingsRowsSkeleton = () => (
  <div aria-hidden="true" className="flex flex-col gap-3">
    {ROWS.map((row) => (
      <Skeleton key={row} className="h-14 w-full" />
    ))}
  </div>
);
