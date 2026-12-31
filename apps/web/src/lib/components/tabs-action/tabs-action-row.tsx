"use client";

import { useState } from "react";
import {
  TABS_ACTION_BESIDE_CLASS,
  TABS_ACTION_PLACE_CLASS,
  TABS_ACTION_ROW_CLASS,
  TABS_ACTION_TABS_CLASS,
} from "../tabs-action-classes";
import { TabsPlacesContext } from "./tabs-places";
import { TabsSeparator } from "./tabs-separator";

export interface TabsActionRowProps {
  /** The tabs: an underlined bar (`SlidingTabsList`, `SlidingNav`). Null
   *  where the page has none to draw (an empty list): the line and the
   *  places stay, so the controls do not move. */
  tabs: React.ReactNode;
  /** What stands right after the tabs, past a separator, when it is the
   *  page's own: a list's search. */
  beside?: React.ReactNode;
  /** Controls at the row's end that are the page's own, the same on every
   *  tab: drawn before any a tab puts there. */
  action?: React.ReactNode;
  /** What is under the row: the tab panels, or the page. Anything in it
   *  may put its controls in the row. */
  children: React.ReactNode;
}

/**
 * The tabs with the open tab's controls on their line, then what is under
 * them. The controls come after the tabs and before the rest, on screen
 * and for the keyboard.
 *
 * The row draws two places: right after the tabs, past a separator (a
 * list's search), and at the row's end (a button such as "Add people", a
 * list's filters). A tab puts its controls there (`TabsBeside`,
 * `TabsAction`) from wherever it is drawn: they stay the tab's own, with
 * their state and their dialogs. Only the open tab is drawn, so a place
 * holds one tab's controls at a time.
 */
export const TabsActionRow = ({
  tabs,
  beside,
  action,
  children,
}: TabsActionRowProps) => {
  const [besidePlace, setBesidePlace] = useState<HTMLElement | null>(null);
  const [endPlace, setEndPlace] = useState<HTMLElement | null>(null);
  return (
    <TabsPlacesContext.Provider value={{ beside: besidePlace, end: endPlace }}>
      <div className={TABS_ACTION_ROW_CLASS}>
        <div className={TABS_ACTION_TABS_CLASS}>{tabs}</div>
        <div ref={setBesidePlace} className={TABS_ACTION_BESIDE_CLASS}>
          {beside ? (
            <>
              <TabsSeparator />
              {beside}
            </>
          ) : null}
        </div>
        <div ref={setEndPlace} className={TABS_ACTION_PLACE_CLASS}>
          {action}
        </div>
      </div>
      {children}
    </TabsPlacesContext.Provider>
  );
};
