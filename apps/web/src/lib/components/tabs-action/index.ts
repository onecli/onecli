/**
 * A tabs row with room on the tabs' line for the open tab's own controls,
 * so they are not on a line of their own under the tabs: `TabsActionRow`
 * draws the line and its two places, and a tab puts its controls there
 * with `TabsBeside` (a search, right after the tabs) and `TabsAction` (a
 * button or filters, at the row's end).
 */
export { TabsAction } from "./tabs-action";
export { TabsActionRow } from "./tabs-action-row";
export { TabsBeside } from "./tabs-beside";
export { useTabsRow } from "./tabs-places";
