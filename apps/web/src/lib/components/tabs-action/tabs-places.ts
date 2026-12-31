"use client";

import { createContext, useContext } from "react";

/** The places a `TabsActionRow` offers on the tabs' line: right after the
 *  tabs, and at the row's end. A place is `null` until it is in the
 *  page. */
export interface TabsPlaces {
  beside: HTMLElement | null;
  end: HTMLElement | null;
}

/** The places of the row above. `undefined`: no row above offers any. */
export const TabsPlacesContext = createContext<TabsPlaces | undefined>(
  undefined,
);

/** The places of the `TabsActionRow` above, or `undefined` with none. */
export const useTabsPlaces = (): TabsPlaces | undefined =>
  useContext(TabsPlacesContext);

/** Whether a `TabsActionRow` is above: a tab's controls go to its line.
 *  False: they are drawn where they stand, and the tab lays them out. */
export const useTabsRow = (): boolean => useTabsPlaces() !== undefined;
