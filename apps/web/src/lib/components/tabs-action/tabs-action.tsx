"use client";

import { createPortal } from "react-dom";
import { useTabsPlaces } from "./tabs-places";

export interface TabsActionProps {
  children: React.ReactNode;
  /** The line the controls are given where no `TabsActionRow` is above
   *  them, and they are drawn where they stand. */
  alone?: string;
}

/**
 * A tab's own controls, drawn at the end of the tabs' line. Under no
 * `TabsActionRow` (the same list in a panel, say) they are drawn where
 * they stand (`alone`).
 */
export const TabsAction = ({ children, alone }: TabsActionProps) => {
  const places = useTabsPlaces();
  if (places === undefined) return <div className={alone}>{children}</div>;
  return places.end ? createPortal(children, places.end) : null;
};
