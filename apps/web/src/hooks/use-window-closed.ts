"use client";

import { useEffect, useRef, type RefObject } from "react";

/** How often to look whether the window was closed. */
const CLOSED_CHECK_MS = 500;

/**
 * Calls `onClosed` when the window in `popup` is closed, while `watching`.
 * A window someone closes posts nothing, so it is looked at every half
 * second. The ref is cleared first, so a closed window is reported once.
 *
 * `onClosed` is read through a ref, like `useAppMessages`: an inline
 * callback does not restart the timer.
 */
export const useWindowClosed = (
  popup: RefObject<Window | null>,
  watching: boolean,
  onClosed: () => void,
) => {
  const onClosedRef = useRef(onClosed);
  useEffect(() => {
    onClosedRef.current = onClosed;
  }, [onClosed]);

  useEffect(() => {
    if (!watching) return;
    const timer = window.setInterval(() => {
      if (popup.current?.closed) {
        popup.current = null;
        onClosedRef.current();
      }
    }, CLOSED_CHECK_MS);
    return () => window.clearInterval(timer);
  }, [popup, watching]);
};
