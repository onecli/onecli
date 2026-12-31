import { TABS_ACTION_ROW_CLASS } from "@/lib/components/tabs-action-classes";

const LINE = TABS_ACTION_ROW_CLASS.split(" ")
  .map((name) => `.${CSS.escape(name)}`)
  .join("");

/** The tabs' line (`TabsActionRow`'s one row) that `element` is on, or
 *  null: found by the row's own look, however the tabs are boxed inside. */
export const tabsLineOf = (element: Element): Element | null =>
  element.closest(LINE);
