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

/**
 * A write refused because the organization's plan lacks what it adds, and
 * not because of who asks: the API says so in a detail of the same `403`.
 */
export const isPlanRefusal = (error: unknown): boolean =>
  error instanceof V2ApiError &&
  error.details.some((detail) => detail.issue === "plan_required");

/**
 * A refusal that asking again will not change: not signed in, not allowed,
 * no such thing. A `429` is a wait, never this.
 */
export const isRefused = (error: unknown): boolean =>
  error instanceof V2ApiError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 429;

/**
 * Whether a read's error takes the place of its content: nothing was ever
 * read, or the API now refuses it. The live screens read again every few
 * seconds, so one dropped answer must not wipe what is already shown: it
 * stays, and the next read brings it up to date.
 */
export const failedToShow = ({
  data,
  error,
}: {
  data: unknown;
  error: unknown;
}): boolean => error !== null && (data === undefined || isRefused(error));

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
