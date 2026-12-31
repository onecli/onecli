"use client";

import { createContext, useContext } from "react";

const InSkeleton = createContext(false);

/** Marks what it holds as part of a page's skeleton. `ScreenSkeleton`
 *  draws it around every skeleton. */
export const SkeletonScope = ({ children }: React.PropsWithChildren) => (
  <InSkeleton value>{children}</InSkeleton>
);

/**
 * Whether this is drawn inside a page's skeleton. The page replaces the
 * skeleton when it loads, so anything that happens once (a note opening
 * by itself) waits for the page.
 */
export const useInSkeleton = (): boolean => useContext(InSkeleton);
