"use client";

import { useEffect, useRef, useState } from "react";

/** How long typing rests before the search is asked for. */
export const SEARCH_DELAY_MS = 250;

export interface DebouncedSearchOptions {
  /** The search in force: the URL's `q`, or a picker's own state. */
  committed: string;
  /** Typed text to the search it asks for (trimmed, capped). */
  normalize: (text: string) => string;
  /** Ask for a new search. Called only when it differs from `committed`. */
  commit: (next: string) => void;
}

/**
 * A search field that asks once typing rests. An empty field asks at once:
 * there is nothing to wait for.
 *
 * The field follows `committed` when it changes by itself (back, forward, a
 * link), and leads it while the person types. When `committed` only caught
 * up with the field, the field keeps its text, so a space typed at the end
 * does not vanish mid-word.
 */
export const useDebouncedSearch = ({
  committed,
  normalize,
  commit,
}: DebouncedSearchOptions) => {
  const [typed, setTyped] = useState({
    text: committed,
    forCommitted: committed,
  });
  if (typed.forCommitted !== committed)
    setTyped({
      text: normalize(typed.text) === committed ? typed.text : committed,
      forCommitted: committed,
    });

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  // What is in force when the wait ends, not when the key was pressed: the
  // screen may have moved on meanwhile (another half of a list, a search
  // that already caught up), and an old `commit` would take it back.
  const latest = useRef({ committed, commit });
  useEffect(() => {
    latest.current = { committed, commit };
  });

  const change = (text: string) => {
    setTyped({ text, forCommitted: committed });
    if (timer.current) clearTimeout(timer.current);
    const next = normalize(text);
    timer.current = setTimeout(
      () => {
        if (next !== latest.current.committed) latest.current.commit(next);
      },
      next === "" ? 0 : SEARCH_DELAY_MS,
    );
  };

  return [typed.text, change] as const;
};
