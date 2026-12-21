/**
 * The underlined bar's own look, shared by the bar (`SlidingNav`,
 * `SlidingTabsList`) and its skeleton (`SlidingBarSkeleton`), so a page
 * lands on the same row its loading screen drew. A plain module, so a
 * server-drawn skeleton reads the strings themselves.
 */

/** The bar: scrolls sideways on a narrow screen. */
export const SLIDING_BAR_CLASS = "max-w-full overflow-x-auto";
/** What the bar scrolls: the row and its marker, in a box as wide as the
 *  row's items (as the bar, where they fit). It clips sideways. The marker
 *  is placed in whole pixels, each rounded on its own, so under the last
 *  item it can end a pixel past the row: clipped here, that pixel never
 *  gives a bar as wide as its items (`TabsActionRow`) something to scroll,
 *  and no scrollbar shows under the tabs. */
export const SLIDING_TRACK_CLASS = "relative w-max min-w-full overflow-x-clip";
/** The row: a hairline under it, the items spaced along it. */
export const SLIDING_ROW_CLASS = "flex justify-start gap-4 border-b";
/** One item's words, never narrower than they are. On a touch screen it is
 *  at least 44px each way, a finger's size: a short word ("All") stands
 *  centred in that width. */
export const SLIDING_ITEM_CLASS =
  "text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex shrink-0 items-center justify-center gap-1.5 px-1 pb-2.5 text-sm pointer-coarse:min-w-11 pointer-coarse:pt-3 pointer-coarse:pb-3 font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2";
