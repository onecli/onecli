import type { Prisma } from "@onecli/db";

/**
 * How long an identity's key works: until its end, and a key with no end
 * (a machine's auth key) until it has gone unused for 90 days. A machine
 * that runs every day keeps its key, and a key nobody uses stops by itself.
 * Its last use is written at most once a minute (`credential-use.ts`), and
 * a key never used counts from when it was made.
 *
 * The one rule, said twice: for a key in hand (`authKeyStands`) and as a
 * query (`liveAuthKeyWhere`). Kept apart from the services, so the key
 * check (`identity-auth.ts`) loads it without loading them.
 */

/** Days unused after which a key with no end stops. */
export const AUTH_KEY_IDLE_DAYS = 90;

const AUTH_KEY_IDLE_MS = AUTH_KEY_IDLE_DAYS * 24 * 60 * 60 * 1000;

/** The last use, or the making, before which a key with no end is idle. */
const idleBefore = (now: Date): Date =>
  new Date(now.getTime() - AUTH_KEY_IDLE_MS);

/** What of a key decides whether it still works by time. */
export interface KeyLife {
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
}

/** Whether a key that is not revoked still works at `now` by time. */
export const authKeyStands = (key: KeyLife, now: Date): boolean =>
  key.expiresAt === null
    ? (key.lastUsedAt ?? key.createdAt).getTime() > idleBefore(now).getTime()
    : key.expiresAt.getTime() > now.getTime();

/**
 * A key of either family that still works at `now`: not revoked, and by
 * `authKeyStands`. One `AND` of its own, so a caller's `OR` beside it is
 * never overwritten.
 */
export const liveAuthKeyWhere = (now: Date) => {
  const idle = idleBefore(now);
  return {
    revokedAt: null,
    AND: [
      {
        OR: [
          { expiresAt: { gt: now } },
          { expiresAt: null, lastUsedAt: { gt: idle } },
          { expiresAt: null, lastUsedAt: null, createdAt: { gt: idle } },
        ],
      },
    ],
  } satisfies Prisma.IdentityAuthKeyWhereInput;
};
