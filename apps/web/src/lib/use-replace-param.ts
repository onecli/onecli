"use client";

import { useCallback } from "react";
import { replaceUrl } from "@/lib/shallow-url";

/**
 * Set or clear one query param on the current URL, keeping the rest,
 * without a server round trip (`replaceUrl`).
 *
 * Only for params no server component reads: a tab, a search box, a
 * filter. Replace, not push: a tab switch is not a place Back should
 * return to. Reads `location` at call time, so two writes in one tick (a
 * keystroke burst) never clobber each other.
 */
export const useReplaceParam = () =>
  useCallback((key: string, value: string | null) => {
    const params = new URLSearchParams(window.location.search);
    if (value) params.set(key, value);
    else params.delete(key);
    const qs = params.toString();
    const { pathname, hash } = window.location;
    replaceUrl(`${pathname}${qs ? `?${qs}` : ""}${hash}`);
  }, []);
