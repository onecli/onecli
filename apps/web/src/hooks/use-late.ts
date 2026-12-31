"use client";

import { useEffect, useState } from "react";

/** False when first drawn, and true for good once `ms` have gone by: how
 *  long a screen waits at most for something it can do without. */
export const useLate = (ms: number): boolean => {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), ms);
    return () => clearTimeout(timer);
  }, [ms]);
  return late;
};
