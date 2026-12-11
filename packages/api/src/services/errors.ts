export type ServiceErrorCode =
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "UNAUTHENTICATED"
  | "UNPROCESSABLE"
  | "CONFLICT"
  | "FORBIDDEN"
  | "GONE"
  | "RATE_LIMITED"
  | "UNAVAILABLE";

/** One machine-readable reason beside an error's message. */
export interface ServiceErrorDetail {
  field: string;
  issue: string;
  message: string;
}

export class ServiceError extends Error {
  readonly code: ServiceErrorCode;
  /**
   * Reasons a client can branch on. Only `/v2` sends them: `/v1` answers
   * its message and type, as it always has.
   */
  readonly details: readonly ServiceErrorDetail[];

  constructor(
    code: ServiceErrorCode,
    message: string,
    details: readonly ServiceErrorDetail[] = [],
  ) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = "ServiceError";
  }
}

/** The reason a 409 carries when a live row already holds the name. */
export const NAME_TAKEN_ISSUE = "name_taken";

/** The 409 for a name a live row already holds, said with `message`. */
export const nameTakenError = (message: string): ServiceError =>
  new ServiceError("CONFLICT", message, [
    { field: "name", issue: NAME_TAKEN_ISSUE, message },
  ]);
