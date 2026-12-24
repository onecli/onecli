"use client";

import { useEffect, useRef, useState } from "react";

/**
 * How long a pointer that stopped moving still counts as on its way to a
 * click. Short, so a list someone only watches, with the pointer left on
 * it, goes on by itself.
 */
export const POINTED_AT_MS = 2_000;

/**
 * Whether the pointer moved over a place just now, or pressed on it.
 * `point` counts as a move, for when the pointer comes back from a dialog.
 */
export const useJustPointedAt = () => {
  const [pointedAt, setPointedAt] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const leave = () => {
    clearTimeout(timer.current);
    setPointedAt(false);
  };
  const point = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(leave, POINTED_AT_MS);
    setPointedAt(true);
  };

  return {
    pointedAt,
    point,
    /** For the place itself. */
    pointerProps: {
      onPointerMove: point,
      onPointerDown: point,
      onPointerLeave: leave,
    },
  };
};
