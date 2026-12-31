/**
 * The look of a tabs row with room for the open tab's own controls,
 * shared by the row (`TabsActionRow`) and its skeleton
 * (`TabsActionRowSkeleton`), so a page lands on the row its loading screen
 * drew. A plain module, so a server-drawn skeleton reads the strings
 * themselves.
 */

/** The row's one line: a hairline under all of it. The tabs, then what
 *  stands beside them, then the place at its end. Where they do not fit
 *  one line (a narrow window), each goes under the one before. On a phone
 *  the tabs take a line of their own and the hairline is theirs alone,
 *  with the controls under it. */
export const TABS_ACTION_ROW_CLASS =
  "group/tabs-row flex flex-wrap items-end gap-x-3 gap-y-2 sm:border-b";
/** The tabs' part. On a phone the row's whole width, the bar's hairline
 *  the row's one line, and no room at all for no tabs. From a tablet up
 *  as wide as the tabs, the bar's hairline over the row's, so the two
 *  read as one line, and in a row with a separator it ends with the
 *  separator's room (its 1px and the 12px before it), so the room goes
 *  with the tabs: what is beside them starts its own line at the line's
 *  start, never past an empty gap. */
export const TABS_ACTION_TABS_CLASS =
  "w-full max-w-full min-w-0 flex-none max-sm:empty:hidden sm:-mb-px sm:w-auto sm:group-has-[[data-slot=tabs-separator]]/tabs-row:pr-3.25";
/** What stands beside the tabs (a list's search), past a separator. It
 *  takes the room between the tabs and the place, also when it is empty,
 *  which is what keeps the place at the row's end. As tall as a control,
 *  with the space under it a margin: see the place. On a phone it takes
 *  no room until something stands in it (the separator alone does not
 *  count), and what does has a line of its own and stands at its end:
 *  the same line for a field and for its skeleton, which has no width
 *  of its own to share a line by. */
export const TABS_ACTION_BESIDE_CLASS =
  "relative mb-1.5 flex min-h-8 min-w-0 flex-auto items-center gap-3 max-sm:hidden max-sm:basis-full max-sm:justify-end max-sm:has-[>:not([data-slot=tabs-separator])]:flex";
/** The separator between the tabs and what is beside them: a short
 *  upright hairline, out of the flow in the tabs' room, 12px from the tabs
 *  and 12px from what is beside them. Drawn only while the two share a
 *  line (`TabsSeparator` reads it into `data-line`). Before that is read,
 *  from a tablet up, where the two most often do. */
export const TABS_ACTION_SEPARATOR_CLASS =
  "bg-border absolute top-1/2 -left-3.25 hidden h-5 w-px -translate-y-1/2 sm:block data-[line=own]:hidden data-[line=shared]:block";
/** The place at the row's end. As tall as a button whether or not
 *  anything is there, so the row keeps its height from one tab to the
 *  next, and from its loading screen to the page. The space under a
 *  control is a margin, not padding: padding is inside the least height,
 *  so an empty place would be that much shorter than one with a button,
 *  and all under the row would move when a button came. On a phone an
 *  empty place takes no room, and a full one stands at the line's end. */
export const TABS_ACTION_PLACE_CLASS =
  "mb-1.5 flex min-h-8 max-w-full items-center gap-2 max-sm:ml-auto max-sm:empty:hidden";
