import { Skeleton } from "@onecli/ui/components/skeleton";
import { StatTile } from "./stat-tile";

/** A strip cell whose number is still loading. Same height as a number. */
export const TileSkeleton = ({ label }: { label: string }) => (
  <StatTile
    label={label}
    aria-busy="true"
    value={<Skeleton className="my-1 h-5 w-10" />}
  />
);
