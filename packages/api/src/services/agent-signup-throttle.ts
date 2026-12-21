import type { Prisma } from "@onecli/db";
import { countedAddress } from "../lib/client-address";
import { hashCredential } from "../lib/credentials";
import {
  deleteStaleCounters,
  lockTries,
  recordWrongTry,
  takeSlot,
} from "../lib/throttle-counter";
import type { ThrottleAnswer } from "../lib/throttle-counter";

/**
 * The limits on agent sign-ups, counted by the shared counters
 * (`lib/throttle-counter.ts`) under prefixes of their own.
 *
 * They are loose on purpose. Agents run on shared addresses (a sandbox
 * provider, a CI fleet, an office), and an unclaimed account is worth
 * little: it lasts 7 days, reaches one host and holds no key of anyone's.
 * What they stop is a flood of accounts and the use of the claim mail to
 * reach strangers.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MINUTE_MS = 60 * 1000;

/**
 * Sign-ups one client address may make in an hour. A sandbox provider puts
 * many agents behind one address, and each makes one sign-up: 20 leaves
 * room for that and still stops a loop.
 */
const SIGNUPS = { limit: 20, windowMs: HOUR_MS };

/**
 * Claim mails one client address may cause in a day, whatever address they
 * go to. An agent mails its one person, perhaps again after a typo: 3.
 */
const MAILS_CAUSED = { limit: 3, windowMs: DAY_MS };

/** Claim mails one person's address is sent in a day. */
const MAILS_RECEIVED = { limit: 1, windowMs: DAY_MS };

/** Wrong codes one person may type in 15 minutes before the lock. */
const WRONG_CODES = {
  limit: 5,
  windowMs: 15 * MINUTE_MS,
  lockMs: 15 * MINUTE_MS,
};

const SIGNUP_PREFIX = "signup-from:";
const MAIL_CAUSED_PREFIX = "signup-mail-from:";
const MAIL_RECEIVED_PREFIX = "signup-mail-to:";
const CODE_PREFIX = "signup-code:";

/**
 * The address is never stored: its keyed hash is. IPv6 is counted by /64,
 * since one sandbox is given a whole range.
 */
const addressHash = (address: string): string =>
  hashCredential(`signup-address:${countedAddress(address)}`);

/** Counts one sign-up for an address, or refuses with how long to wait. */
export const takeSignupSlot = (
  tx: Prisma.TransactionClient,
  address: string,
  now: Date,
): Promise<ThrottleAnswer> =>
  takeSlot(tx, `${SIGNUP_PREFIX}${addressHash(address)}`, SIGNUPS, now);

/**
 * Counts one claim mail: against the address that causes it, then against
 * the address it goes to. In that order, so a caller past its own limit
 * cannot use up the one mail a day of somebody else's address.
 */
export const takeMailSlot = async (
  tx: Prisma.TransactionClient,
  mail: { address: string; emailHash: string },
  now: Date,
): Promise<boolean> => {
  const caused = await takeSlot(
    tx,
    `${MAIL_CAUSED_PREFIX}${addressHash(mail.address)}`,
    MAILS_CAUSED,
    now,
  );
  if (!caused.allowed) return false;
  const received = await takeSlot(
    tx,
    `${MAIL_RECEIVED_PREFIX}${mail.emailHash}`,
    MAILS_RECEIVED,
    now,
  );
  return received.allowed;
};

/**
 * Takes the person's lock for the rest of the transaction and says whether
 * their code field is locked. Call it before the code is looked at.
 */
export const lockCodeTries = (
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date,
): Promise<ThrottleAnswer> => lockTries(tx, `${CODE_PREFIX}${userId}`, now);

/** Counts one wrong code. The caller holds the lock (`lockCodeTries`). */
export const recordWrongSignupCode = (
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date,
): Promise<void> =>
  recordWrongTry(tx, `${CODE_PREFIX}${userId}`, WRONG_CODES, now);

/** Deletes the sign-up counters whose window and lock are both over. */
export const deleteStaleSignupCounters = async (
  client: Prisma.TransactionClient,
  now: Date,
): Promise<number> => {
  let deleted = 0;
  for (const [prefix, { windowMs }] of [
    [SIGNUP_PREFIX, SIGNUPS],
    [MAIL_CAUSED_PREFIX, MAILS_CAUSED],
    [MAIL_RECEIVED_PREFIX, MAILS_RECEIVED],
    [CODE_PREFIX, WRONG_CODES],
  ] as const) {
    deleted += await deleteStaleCounters(client, { prefix, windowMs }, now);
  }
  return deleted;
};
