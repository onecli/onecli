/**
 * Whether the person asked for less motion. Asked each time it matters,
 * since the setting can change while the page is open. False where the
 * page has no media queries (jsdom).
 */
export const prefersReducedMotion = (): boolean =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;
