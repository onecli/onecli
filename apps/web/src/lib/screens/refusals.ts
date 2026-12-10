import { V2ApiError } from "@/lib/api/v2-client";

/**
 * A refusal that means "no such thing for you". The API answers 404 for an
 * id outside the organization and 403 for one the person cannot use. A
 * screen shows one picture for both, so a link never tells a stranger that
 * an id is real.
 */
export const isNotYours = (error: unknown): boolean =>
  error instanceof V2ApiError && (error.status === 403 || error.status === 404);

/** A 404: no such thing for the person, or no longer. */
export const isNotFound = (error: unknown): boolean =>
  error instanceof V2ApiError && error.status === 404;

/** The request id of a failed call, to quote when asking for help. */
export const requestIdOf = (error: unknown): string | null =>
  error instanceof V2ApiError ? error.requestId : null;

/**
 * The retry rule of a `/v2` read: one more try for a dropped connection or
 * a server error, none for a refusal. Asking again does not change a 404,
 * and the person would wait twice as long to be told.
 */
export const retryUnlessRefused = (failures: number, error: unknown): boolean =>
  failures < 1 &&
  !(error instanceof V2ApiError && error.status >= 400 && error.status < 500);

/**
 * A later page's cursor that the API no longer takes (400): a dead link,
 * not a failure. The list offers its first page, not Try again.
 */
export const isDeadCursor = (cursor: string | null, error: unknown): boolean =>
  cursor !== null && error instanceof V2ApiError && error.status === 400;
