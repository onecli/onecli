/** The answer to "confirm it's you". */
export type ConfirmResult =
  | "confirmed"
  | "wrong_password"
  | "too_many_attempts"
  | "unsupported";

/**
 * When the person behind a signed-in request last confirmed it's them. The
 * recent sign-in check (`lib/recent-sign-in.ts`) reads it before a key is
 * made or a sign-up is approved. It must read the server's own record (the
 * session row, or the signed token), never a value the client sets.
 */
export interface SessionFreshness {
  /** When the request's session last confirmed it's them, or null. */
  lastConfirmedAt(request: Request): Promise<Date | null>;
  /**
   * Checks the person's password again and records the time on the
   * session. `unsupported` when the sign-in has no password here (the
   * person signs in again instead).
   */
  confirm(request: Request, password: string): Promise<ConfirmResult>;
}

/** Until the host sets one, nothing counts as recent. Fails closed. */
const neverFresh: SessionFreshness = {
  lastConfirmedAt: async () => null,
  confirm: async () => "unsupported",
};

let current: SessionFreshness = neverFresh;

/** Set by the host at boot (`createApiApp` options). Null resets. */
export const initSessionFreshness = (f: SessionFreshness | null) => {
  current = f ?? neverFresh;
};

export const getSessionFreshness = (): SessionFreshness => current;
