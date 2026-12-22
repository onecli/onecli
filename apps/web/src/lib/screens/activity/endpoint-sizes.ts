/**
 * The endpoint cell's measures: the service's mark, the room beside it,
 * the host's type, and the height of the host over its path. A narrow log
 * (a session's panel) has a smaller mark beside a smaller host, so more of
 * the host stays in view. The rows and their loading picture read the
 * same measures, so nothing moves when the rows land.
 */
const FULL = {
  mark: "sm",
  gap: "gap-2.5",
  host: "text-base",
  // A base line (24px) over the path's xs line (16px).
  lines: "h-10",
} as const;

const NARROW = {
  mark: "xs",
  gap: "gap-2",
  host: "text-sm",
  // A small line (20px) over the path's xs line (16px).
  lines: "h-9",
} as const;

type EndpointSizes = typeof FULL | typeof NARROW;

/** The full log's measures, or a narrow log's (`compact`). */
export const endpointSizes = (compact: boolean): EndpointSizes =>
  compact ? NARROW : FULL;
