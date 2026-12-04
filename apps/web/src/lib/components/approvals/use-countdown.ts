"use client";

import { useNow } from "@/hooks/use-now";

/** Whole seconds from `now` until an RFC 3339 timestamp, clamped at 0. */
export const secondsUntil = (iso: string, now: number): number => {
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? 0 : Math.max(0, Math.round((ms - now) / 1000));
};

/** Seconds remaining until `expiresAt` (RFC 3339), clamped at 0, ticking every
 *  second. A component that needs the clock too reads `useNow` once and
 *  calls `secondsUntil` itself, so it runs one timer, not two. */
export const useCountdown = (expiresAt: string): number =>
  secondsUntil(expiresAt, useNow());

/** Format a seconds count as `m:ss`. */
export const formatCountdown = (seconds: number): string => {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
};
