import { cn } from "@onecli/ui/lib/utils";
import {
  SLIDING_BAR_CLASS,
  SLIDING_ITEM_CLASS,
  SLIDING_ROW_CLASS,
} from "./sliding-bar-classes";

export interface SlidingBarSkeletonProps {
  /** The bar's words, as the page draws them. */
  labels: readonly string[];
  /** The place of the one the page opens on: the marker is under it. */
  current?: number;
  className?: string;
}

/**
 * An underlined bar while its page loads: its own words, which no read is
 * needed for, and the green marker under the one the page opens on. The
 * same row as the bar's, so the page lands without a jump. Hidden from a
 * screen reader: the page's skeleton says it is loading.
 */
export const SlidingBarSkeleton = ({
  labels,
  current = 0,
  className,
}: SlidingBarSkeletonProps) => (
  <div aria-hidden="true" className={cn(SLIDING_BAR_CLASS, className)}>
    <div className={SLIDING_ROW_CLASS}>
      {labels.map((label, index) => (
        <span
          key={label}
          className={cn(
            SLIDING_ITEM_CLASS,
            "relative",
            index === current && "text-foreground",
          )}
        >
          {label}
          {index === current ? (
            // Over the row's hairline, as the bar's own marker is.
            <span className="bg-brand absolute inset-x-0 -bottom-px h-0.5" />
          ) : null}
        </span>
      ))}
    </div>
  </div>
);
