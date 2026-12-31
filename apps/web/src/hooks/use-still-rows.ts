"use client";

import { useState } from "react";

interface Row {
  id: string;
}

/** The rows on screen and the newest answer's, as what to draw next. */
type Keep = <R extends Row>(shown: readonly R[], latest: readonly R[]) => R[];

const byId = <R extends Row>(rows: readonly R[]) =>
  new Map(rows.map((row) => [row.id, row]));

/**
 * The rows on screen stay, each as the newest answer has it, and new ones
 * wait. A row that is past the newest answer's end stays as it was.
 */
export const keepRows: Keep = (shown, latest) => {
  const newest = byId(latest);
  return shown.map((row) => newest.get(row.id) ?? row);
};

/**
 * The rows on screen stay where they are, also one the newest answer no
 * longer has, and new ones come after them.
 */
export const keepPlaces: Keep = (shown, latest) => {
  const placed = byId(shown);
  return [
    ...keepRows(shown, latest),
    ...latest.filter(({ id }) => !placed.has(id)),
  ];
};

const isSame = (a: readonly Row[], b: readonly Row[]): boolean =>
  a.length === b.length && a.every((row, at) => row === b[at]);

export interface StillRows {
  /** Which list the rows are of: its filters and its page. Another list is
   *  never held back by this one. `null`: of none yet, still loading. */
  list: string | null;
  still: boolean;
  /** What stays. */
  keep: Keep;
}

/**
 * The rows of a list that is read again by itself, held still while
 * `still`: a row must not leave from under the pointer on its way to a
 * click. Otherwise, the rows as they are.
 */
export const useStillRows = <R extends Row>(
  rows: R[],
  { list, still, keep }: StillRows,
): R[] => {
  // Kept only while held: a list nobody points at draws once an answer.
  const [held, setHeld] = useState<{ list: string; rows: R[] } | null>(null);
  if (!still || list === null) {
    if (held) setHeld(null);
    return rows;
  }
  // The first rows held are the ones on screen: `still` comes from a
  // pointer or a click, not with a new answer.
  const same = held?.list === list ? held.rows : null;
  const next = same ? keep(same, rows) : rows;
  if (same && isSame(next, same)) return same;
  setHeld({ list, rows: next });
  return next;
};
