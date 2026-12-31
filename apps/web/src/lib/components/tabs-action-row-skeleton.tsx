import { TabsSeparator } from "./tabs-action/tabs-separator";
import {
  TABS_ACTION_BESIDE_CLASS,
  TABS_ACTION_PLACE_CLASS,
  TABS_ACTION_ROW_CLASS,
  TABS_ACTION_TABS_CLASS,
} from "./tabs-action-classes";

export interface TabsActionRowSkeletonProps {
  /** The tabs' skeleton (`SlidingBarSkeleton`). */
  tabs: React.ReactNode;
  /** What stands beside the tabs while the page loads (a search). */
  beside?: React.ReactNode;
  /** What stands in the place while the page loads. Left out: the place
   *  is kept, empty. */
  children?: React.ReactNode;
}

/**
 * A `TabsActionRow` while its page loads: the same line, with the same
 * room in it, so nothing moves when the page lands. Its separator is the
 * row's own, drawn where the row draws it.
 */
export const TabsActionRowSkeleton = ({
  tabs,
  beside,
  children,
}: TabsActionRowSkeletonProps) => (
  <div className={TABS_ACTION_ROW_CLASS}>
    <div className={TABS_ACTION_TABS_CLASS}>{tabs}</div>
    <div aria-hidden="true" className={TABS_ACTION_BESIDE_CLASS}>
      {beside ? (
        <>
          <TabsSeparator />
          {beside}
        </>
      ) : null}
    </div>
    <div aria-hidden="true" className={TABS_ACTION_PLACE_CLASS}>
      {children}
    </div>
  </div>
);
