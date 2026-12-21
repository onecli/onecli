"use client";

import { useCallback, useSyncExternalStore } from "react";

const canMatch = (): boolean =>
  typeof window !== "undefined" && typeof window.matchMedia === "function";

/**
 * Whether a media query matches now, kept current as the screen changes.
 * Read on the first render, so what depends on it never draws one frame in
 * the wrong form (the shared `useIsMobile` starts at `false` and flips in
 * an effect). False on the server, and where the browser has no
 * `matchMedia`.
 */
export const useMediaQuery = (query: string): boolean => {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!canMatch()) return () => {};
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => canMatch() && window.matchMedia(query).matches,
    () => false,
  );
};
