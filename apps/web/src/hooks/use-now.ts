"use client";

import { useEffect, useState } from "react";

/**
 * The current time (ms epoch), read again every second: for render logic
 * that depends on the clock, which must not call `Date.now()` while
 * rendering. Read it in the smallest component that shows the time, so a
 * tick redraws only that.
 */
export const useNow = (): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
};
