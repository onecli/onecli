"use client";

import { useSyncExternalStore } from "react";

const subscribe = (onChange: () => void) => {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
};

const isVisible = () => document.visibilityState === "visible";

/**
 * Whether the page is on show: its tab is the front one, in a window that
 * is not minimized. `false` while the server renders, where nothing shows.
 */
export const usePageVisible = (): boolean =>
  useSyncExternalStore(subscribe, isVisible, () => false);
