import { LayoutGrid, List } from "lucide-react";
import { Skeleton } from "@onecli/ui/components/skeleton";

const ICONS = [
  ["grid", LayoutGrid],
  ["list", List],
] as const;

/**
 * The grid or list toggle while the page loads: its two items at their own
 * size (32px tall, 12px either side of the icon, the joined 1px borders),
 * the icons drawn unseen, so the toggle lands without a jump. Hidden from
 * a screen reader: the page says it is loading.
 */
export const VaultsViewToggleSkeleton = () => (
  <Skeleton
    aria-hidden="true"
    data-toggle-skeleton=""
    className="flex h-8 w-fit shrink-0 rounded-md text-transparent"
  >
    {ICONS.map(([view, Icon]) => (
      <span
        key={view}
        className="flex items-center border-y border-r border-transparent px-3 first:border-l"
      >
        <Icon className="size-4" />
      </span>
    ))}
  </Skeleton>
);
