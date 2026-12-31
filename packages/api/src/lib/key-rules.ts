import { Prisma } from "@onecli/db";

/**
 * The rules every table of keys shares (a person's API keys, an identity's
 * auth keys): how long a key lives, and how a taken name is told from any
 * other refused write.
 */

const DEFAULT_KEY_EXPIRY_DAYS = 90;
export const MAX_KEY_EXPIRY_DAYS = 365;

const DAY_MS = 24 * 60 * 60 * 1000;

/** When a key made at `now` ends: in `days` (1 to 365), or the default. */
export const keyEndsAt = (
  days: number | undefined,
  now: Date = new Date(),
): Date => new Date(now.getTime() + (days ?? DEFAULT_KEY_EXPIRY_DAYS) * DAY_MS);

/** As `keyEndsAt`, for a key that may never end: `null` days is no end. */
export const keyExpiry = (
  days: number | null | undefined,
  now: Date = new Date(),
): Date | null => (days === null ? null : keyEndsAt(days, now));

/**
 * Whether a write was refused because a live row holds its name. Read from
 * what the refused unique index covers: its columns, or its own name when
 * it is a partial index the schema file cannot say.
 */
export const isNameTaken = (err: unknown): boolean => {
  if (
    !(err instanceof Prisma.PrismaClientKnownRequestError) ||
    err.code !== "P2002"
  ) {
    return false;
  }
  const target: unknown = err.meta?.target;
  if (Array.isArray(target)) return target.includes("name");
  return typeof target === "string" && /(^|_)name(_|$)/.test(target);
};
