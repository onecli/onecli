/** Usage's two pages over the same requests: the counts and the log. */
export type UsagePage = "summary" | "activity";

/** The pages in their bar's order, with their words: on the bar
 *  (`UsageNav`) and on each page's loading bar. Summary, not Overview or
 *  Dashboard: the sidebar's vault rows above already have an Overview. */
export const USAGE_PAGES: readonly { page: UsagePage; label: string }[] = [
  { page: "summary", label: "Summary" },
  { page: "activity", label: "Activity" },
];

/** The bar's words, in order. */
export const USAGE_PAGE_LABELS = USAGE_PAGES.map(({ label }) => label);
