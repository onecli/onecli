import type { Prisma } from "@onecli/db";
import { hashCredential } from "../lib/credentials";

/**
 * The counters behind the limits on agent session requests. They live in PostgreSQL so every
 * API process shares them and a build with no cache server has them too.
 *
 * Each counter is read and written under an advisory lock on its key, held
 * to the end of the caller's transaction, so calls that arrive together
 * are counted one after the other and none slips past the limit.
 */

const MINUTE_MS = 60 * 1000;

/**
 * New requests one client address may start in an hour. A request is made
 * each time a session runs out, by every agent, and a whole office can sit
 * behind one address: 60 leaves room for that and still stops a flood.
 */
export const AGENT_SESSION_REQUEST_CREATES_PER_HOUR = 60;
export const AGENT_SESSION_REQUEST_CREATE_WINDOW_MS = 60 * MINUTE_MS;

/** Wrong codes one person may type in 15 minutes before the lock. */
export const AGENT_SESSION_REQUEST_WRONG_CODES = 5;
export const AGENT_SESSION_REQUEST_WRONG_CODE_WINDOW_MS = 15 * MINUTE_MS;
export const AGENT_SESSION_REQUEST_LOCK_MS = 15 * MINUTE_MS;

/** The address is never stored: its keyed hash is. */
export const addressThrottleKey = (address: string): string =>
  `address:${hashCredential(`agent-session-request-address:${address}`)}`;

export const personThrottleKey = (userId: string): string => `person:${userId}`;

const lockKey = (tx: Prisma.TransactionClient, key: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-session-request-throttle:${key}`}))`;

const secondsUntil = (then: Date, now: Date): number =>
  Math.max(1, Math.ceil((then.getTime() - now.getTime()) / 1000));

export type ThrottleAnswer =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

/**
 * Counts one new request for an address. Refused once the hour holds
 * `AGENT_SESSION_REQUEST_CREATES_PER_HOUR`: a refused call is not counted, so the hour
 * ends when its first call is an hour old.
 */
export const takeCreateSlot = async (
  tx: Prisma.TransactionClient,
  address: string,
  now: Date,
): Promise<ThrottleAnswer> => {
  const key = addressThrottleKey(address);
  await lockKey(tx, key);
  const row = await tx.agentSessionRequestThrottle.findUnique({
    where: { key },
  });
  const windowOver =
    !row ||
    now.getTime() - row.windowStart.getTime() >=
      AGENT_SESSION_REQUEST_CREATE_WINDOW_MS;
  if (!row || windowOver) {
    await tx.agentSessionRequestThrottle.upsert({
      where: { key },
      create: { key, windowStart: now, count: 1 },
      update: { windowStart: now, count: 1, lockedUntil: null },
    });
    return { allowed: true };
  }
  if (row.count >= AGENT_SESSION_REQUEST_CREATES_PER_HOUR) {
    const windowEnd = new Date(
      row.windowStart.getTime() + AGENT_SESSION_REQUEST_CREATE_WINDOW_MS,
    );
    return { allowed: false, retryAfterSeconds: secondsUntil(windowEnd, now) };
  }
  await tx.agentSessionRequestThrottle.update({
    where: { key },
    data: { count: row.count + 1 },
  });
  return { allowed: true };
};

/**
 * Takes the person's lock for the rest of the transaction and says whether
 * their code field is locked. Call it before the code is looked at, so the
 * guesses of one person are checked one at a time.
 */
export const lockPersonTries = async (
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date,
): Promise<ThrottleAnswer> => {
  const key = personThrottleKey(userId);
  await lockKey(tx, key);
  const row = await tx.agentSessionRequestThrottle.findUnique({
    where: { key },
  });
  if (row?.lockedUntil && row.lockedUntil.getTime() > now.getTime()) {
    return {
      allowed: false,
      retryAfterSeconds: secondsUntil(row.lockedUntil, now),
    };
  }
  return { allowed: true };
};

/**
 * Counts one wrong code. The fifth inside the window sets the lock. The
 * caller holds the person's lock (`lockPersonTries`).
 */
export const recordWrongCode = async (
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date,
): Promise<void> => {
  const key = personThrottleKey(userId);
  const row = await tx.agentSessionRequestThrottle.findUnique({
    where: { key },
  });
  const fresh =
    !row ||
    row.lockedUntil !== null ||
    now.getTime() - row.windowStart.getTime() >=
      AGENT_SESSION_REQUEST_WRONG_CODE_WINDOW_MS;
  const count = fresh || !row ? 1 : row.count + 1;
  const windowStart = fresh || !row ? now : row.windowStart;
  const lockedUntil =
    count >= AGENT_SESSION_REQUEST_WRONG_CODES
      ? new Date(now.getTime() + AGENT_SESSION_REQUEST_LOCK_MS)
      : null;
  await tx.agentSessionRequestThrottle.upsert({
    where: { key },
    create: { key, windowStart, count, lockedUntil },
    update: { windowStart, count, lockedUntil },
  });
};

/** Deletes the counters whose window and lock are both over. */
export const deleteStaleThrottles = async (
  client: Prisma.TransactionClient,
  now: Date,
): Promise<number> => {
  const { count } = await client.agentSessionRequestThrottle.deleteMany({
    where: {
      windowStart: {
        lte: new Date(now.getTime() - AGENT_SESSION_REQUEST_CREATE_WINDOW_MS),
      },
      OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
    },
  });
  return count;
};
