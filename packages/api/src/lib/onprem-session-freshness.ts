import { isAPIError } from "better-auth/api";
import { db } from "@onecli/db";
import type {
  ConfirmResult,
  SessionFreshness,
} from "../providers/session-freshness";
import { getOnpremAuth } from "./better-auth";
import { logger } from "./logger";
import { logSessionReadFailure } from "./onprem-session-provider";

/**
 * The self-hosted "confirm it's you". The session row is better-auth's
 * (`sessions`). Two times on it count, whichever is later: `created_at`,
 * when its person signed in (better-auth only makes a row after it checked a
 * password or a Google sign-in, and a row's `created_at` never moves when
 * the session slides), and `reauthenticated_at`, the last time they typed
 * their password again. That is the hosted rule too, which reads the
 * token's sign-in time. `reauthenticated_at` is only ever written here,
 * after better-auth itself checked the password for that session. Both are
 * read back from the row, so no client value reaches them.
 */

/** Wrong passwords allowed per session in one window, before a wait. */
export const CONFIRM_MAX_FAILURES = 5;
export const CONFIRM_WINDOW_MS = 15 * 60 * 1000;

/**
 * Failed tries per session id, in this process. Only a signed-in session
 * reaches it (the session is checked first), an entry goes when its window
 * ends or its password checks out, and the map never holds more than
 * `CONFIRM_MAX_TRACKED` sessions: past that, ended windows are swept, then
 * the oldest entry goes.
 */
const failures = new Map<string, number[]>();
export const CONFIRM_MAX_TRACKED = 10_000;

const recordFailure = (sessionId: string, kept: number[], now: number) => {
  failures.delete(sessionId);
  if (failures.size >= CONFIRM_MAX_TRACKED) {
    for (const [id, times] of failures) {
      if (times.every((t) => now - t >= CONFIRM_WINDOW_MS)) failures.delete(id);
    }
  }
  if (failures.size >= CONFIRM_MAX_TRACKED) {
    const oldest = failures.keys().next().value;
    if (oldest !== undefined) failures.delete(oldest);
  }
  failures.set(sessionId, [...kept, now]);
};

/** Test seam: how many sessions are tracked. */
export const trackedConfirmSessions = () => failures.size;

const recentFailures = (sessionId: string, now: number): number[] => {
  const kept = (failures.get(sessionId) ?? []).filter(
    (t) => now - t < CONFIRM_WINDOW_MS,
  );
  if (kept.length === 0) failures.delete(sessionId);
  else failures.set(sessionId, kept);
  return kept;
};

/** Test seam: forget every failed try. */
export const resetConfirmFailures = () => failures.clear();

type SessionLookup = { id: string; userId: string } | null;

const currentSession = async (request: Request): Promise<SessionLookup> => {
  try {
    const found = await getOnpremAuth().api.getSession({
      headers: request.headers,
    });
    return found ? { id: found.session.id, userId: found.user.id } : null;
  } catch (err) {
    logSessionReadFailure(err);
    return null;
  }
};

export const onpremSessionFreshness: SessionFreshness = {
  lastConfirmedAt: async (request) => {
    const session = await currentSession(request);
    if (!session) return null;
    const row = await db.session.findUnique({
      where: { id: session.id },
      select: { createdAt: true, reauthenticatedAt: true },
    });
    if (!row) return null;
    const again = row.reauthenticatedAt;
    return again && again > row.createdAt ? again : row.createdAt;
  },

  confirm: async (request, password): Promise<ConfirmResult> => {
    const session = await currentSession(request);
    if (!session) return "unsupported";
    const now = Date.now();
    if (recentFailures(session.id, now).length >= CONFIRM_MAX_FAILURES) {
      return "too_many_attempts";
    }
    const hasPassword = await db.account.findFirst({
      where: { userId: session.userId, providerId: "credential" },
      select: { id: true },
    });
    if (!hasPassword) return "unsupported";
    try {
      await getOnpremAuth().api.verifyPassword({
        body: { password },
        headers: request.headers,
      });
    } catch (err) {
      if (isAPIError(err)) {
        recordFailure(session.id, recentFailures(session.id, now), now);
        return "wrong_password";
      }
      logger.error({ err }, "password check failed");
      throw err;
    }
    failures.delete(session.id);
    await db.session.update({
      where: { id: session.id },
      data: { reauthenticatedAt: new Date(now) },
    });
    return "confirmed";
  },
};
