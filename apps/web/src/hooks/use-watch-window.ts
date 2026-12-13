"use client";

import { useEffect, useState } from "react";

/** How long a page left alone keeps watching. */
export const WATCH_WINDOW_MS = 10 * 60 * 1_000;

/**
 * Whether a page still watches for what is done outside it: an agent that
 * signs in, or a session started from a terminal. It watches for 10
 * minutes from when it opens, then stops asking, quietly. The person
 * coming back to the tab (it gets the focus, or is shown again) starts
 * another 10 minutes, so the page never stays behind what was done
 * meanwhile.
 */
export const useWatchWindow = (): boolean => {
  const [watching, setWatching] = useState(true);
  // Each window has its own deadline.
  const [round, setRound] = useState(0);
  // Only a deadline timer, never a data fetch: React Query owns polling.
  useEffect(() => {
    const timer = setTimeout(() => setWatching(false), WATCH_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [round]);
  useEffect(() => {
    if (watching) return;
    const resume = () => {
      if (document.visibilityState !== "visible") return;
      setWatching(true);
      setRound((n) => n + 1);
    };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [watching]);
  return watching;
};
