"use client";

import { createPortal } from "react-dom";
import { useTabsPlaces } from "./tabs-places";
import { TabsSeparator } from "./tabs-separator";

export interface TabsBesideProps {
  children: React.ReactNode;
  /** The line the search is given where no `TabsActionRow` is above it,
   *  and it is drawn where it stands. */
  alone?: string;
}

/**
 * A tab's own search, drawn right after the tabs, past a separator. Under
 * no `TabsActionRow` it is drawn where it stands (`alone`), with no
 * separator.
 */
export const TabsBeside = ({ children, alone }: TabsBesideProps) => {
  const places = useTabsPlaces();
  if (places === undefined) return <div className={alone}>{children}</div>;
  return places.beside
    ? createPortal(
        <>
          <TabsSeparator />
          {children}
        </>,
        places.beside,
      )
    : null;
};
