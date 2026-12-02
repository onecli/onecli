export interface TabBarSkeletonProps {
  /** The tabs' own words. They never change, so the bar shows them at
   *  once; only what each tab holds is still on its way. */
  labels: readonly string[];
}

/**
 * An underlined tab bar while its screen loads: the same row, hairline and
 * spacing as `SlidingTabsList` / `SlidingNav`, the words muted and inert
 * (the real bar replaces it, with its marker on the open tab).
 */
export const TabBarSkeleton = ({ labels }: TabBarSkeletonProps) => (
  <div
    aria-hidden="true"
    className="flex max-w-full justify-start gap-4 overflow-hidden border-b"
  >
    {labels.map((label) => (
      <span
        key={label}
        className="text-muted-foreground px-1 pb-2.5 text-sm font-medium whitespace-nowrap"
      >
        {label}
      </span>
    ))}
  </div>
);
