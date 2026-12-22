import type { Prisma } from "@onecli/db";

/**
 * Counters shared by every API process: how many of something a key
 * started in a window, and how many wrong tries a key made before it is
 * locked. They live in PostgreSQL (`agent_session_request_throttles`), so
 * a build with no cache server has them too.
 *
 * A caller names its counters with a prefix of its own (`signup-from:`,
 * `signup-code:`), and passes the limit and the window: this file knows no
 * limit. Each counter is read and written under an advisory lock on its
 * key, held to the end of the caller's transaction, so calls that arrive
 * together are counted one after the other and none slips past the limit.
 */

export type ThrottleAnswer =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

/** How many a key may start in one window. */
export interface SlotLimit {
  limit: number;
  windowMs: number;
}

/** How many wrong tries in one window lock a key, and for how long. */
export interface TryLimit extends SlotLimit {
  lockMs: number;
}

// The lock's name is the table's first user's, kept as it is: an API
// process of the version before takes the same lock for the same key while
// a deploy runs both.
const lockKey = (tx: Prisma.TransactionClient, key: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-session-request-throttle:${key}`}))`;

const secondsUntil = (then: Date, now: Date): number =>
  Math.max(1, Math.ceil((then.getTime() - now.getTime()) / 1000));

/**
 * Counts one for `key`. Refused once the window holds `limit`: a refused
 * call is not counted, so the window ends when its first call is
 * `windowMs` old.
 */
export const takeSlot = async (
  tx: Prisma.TransactionClient,
  key: string,
  { limit, windowMs }: SlotLimit,
  now: Date,
): Promise<ThrottleAnswer> => {
  await lockKey(tx, key);
  const row = await tx.throttleCounter.findUnique({
    where: { key },
  });
  if (!row || now.getTime() - row.windowStart.getTime() >= windowMs) {
    await tx.throttleCounter.upsert({
      where: { key },
      create: { key, windowStart: now, count: 1 },
      update: { windowStart: now, count: 1, lockedUntil: null },
    });
    return { allowed: true };
  }
  if (row.count >= limit) {
    const windowEnd = new Date(row.windowStart.getTime() + windowMs);
    return { allowed: false, retryAfterSeconds: secondsUntil(windowEnd, now) };
  }
  await tx.throttleCounter.update({
    where: { key },
    data: { count: row.count + 1 },
  });
  return { allowed: true };
};

/**
 * Takes the key's lock for the rest of the transaction and says whether
 * the key is locked. Call it before the try is looked at, so the tries of
 * one key are checked one at a time.
 */
export const lockTries = async (
  tx: Prisma.TransactionClient,
  key: string,
  now: Date,
): Promise<ThrottleAnswer> => {
  await lockKey(tx, key);
  const row = await tx.throttleCounter.findUnique({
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
 * Counts one wrong try. The one that reaches `limit` inside the window
 * sets the lock. The caller holds the key's lock (`lockTries`).
 */
export const recordWrongTry = async (
  tx: Prisma.TransactionClient,
  key: string,
  { limit, windowMs, lockMs }: TryLimit,
  now: Date,
): Promise<void> => {
  const row = await tx.throttleCounter.findUnique({
    where: { key },
  });
  // A counter whose window is over, or that was locked, starts again.
  const open =
    row &&
    row.lockedUntil === null &&
    now.getTime() - row.windowStart.getTime() < windowMs
      ? row
      : null;
  const count = open ? open.count + 1 : 1;
  const windowStart = open ? open.windowStart : now;
  const lockedUntil = count >= limit ? new Date(now.getTime() + lockMs) : null;
  await tx.throttleCounter.upsert({
    where: { key },
    create: { key, windowStart, count, lockedUntil },
    update: { windowStart, count, lockedUntil },
  });
};

/**
 * Deletes the counters under `prefix` whose window (`windowMs`) and lock
 * are both over. Each caller deletes its own, with its own window: a
 * counter of a day must outlive one of an hour.
 */
export const deleteStaleCounters = async (
  client: Prisma.TransactionClient,
  { prefix, windowMs }: { prefix: string; windowMs: number },
  now: Date,
): Promise<number> => {
  const { count } = await client.throttleCounter.deleteMany({
    where: {
      key: { startsWith: prefix },
      windowStart: { lte: new Date(now.getTime() - windowMs) },
      OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
    },
  });
  return count;
};
