// What the Overview's requests read and draw, in a module of their own so
// the page's loading picture can use them without the charting library.

/** The span the Overview counts over: the chart's days, and the day the
 *  Requests today number reads from the same answer. */
export const OVERVIEW_DAYS = 14;

/** The requests chart's plot height. The chart keeps it with no requests,
 *  and its placeholder draws it, so the page does not jump. */
export const PLOT_HEIGHT = 170;

/** How many of the newest requests the Overview lists, and its loading
 *  picture draws. */
export const OVERVIEW_ACTIVITY_ROWS = 5;
