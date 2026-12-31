"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { V2ApiError } from "@/lib/api/v2-client";

/** The API's own wait after too many wrong codes, when it names none. */
const DEFAULT_WAIT_SECONDS = 15 * 60;

/**
 * Too many wrong codes (429) lock the form until the API's wait is over.
 * `lockFrom` is a mutation's `onError`: any other refusal leaves the form
 * as it is. The lock lifts by itself, and a reload asks the API again.
 */
export const useWrongCodeLock = () => {
  const [locked, setLocked] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const lockFrom = useCallback((error: unknown) => {
    if (!(error instanceof V2ApiError) || error.status !== 429) return;
    if (timer.current) clearTimeout(timer.current);
    setLocked(true);
    timer.current = setTimeout(
      () => setLocked(false),
      (error.retryAfterSeconds ?? DEFAULT_WAIT_SECONDS) * 1000,
    );
  }, []);
  return { locked, lockFrom };
};
