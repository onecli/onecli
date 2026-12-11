/**
 * The underlined bar's own look, shared by the bar (`SlidingNav`,
 * `SlidingTabsList`) and its skeleton (`SlidingBarSkeleton`), so a page
 * lands on the same row its loading screen drew. A plain module, so a
 * server-drawn skeleton reads the strings themselves.
 */

/** The bar: scrolls sideways on a narrow screen, and holds the marker. */
export const SLIDING_BAR_CLASS = "relative max-w-full overflow-x-auto";
/** The row: a hairline under it, the items spaced along it. */
export const SLIDING_ROW_CLASS = "flex justify-start gap-4 border-b";
/** One item's words. */
export const SLIDING_ITEM_CLASS =
  "text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex items-center gap-1.5 px-1 pb-2.5 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2";
