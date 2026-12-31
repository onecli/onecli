import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { logger } from "../lib/logger";
import {
  endUnclaimedSignup,
  settleClaimedSignup,
} from "./agent-signup-service";
import { deleteStaleSignupCounters } from "./agent-signup-throttle";

/**
 * The hourly clean-up of agent sign-ups.
 *
 * - An unclaimed sign-up whose 7 days are over: its account is deleted
 *   (the organization, its vault, sessions and device, and the placeholder
 *   person), then its row.
 * - A claimed sign-up that still names its unclaimed account: the claim
 *   deletes that account itself, and this is for one it could not.
 * - A claimed sign-up kept its 30 days: its row is deleted. Nothing else
 *   hangs on it.
 * - The sign-up counters whose window is over.
 *
 * Each sign-up is done by itself, and a failure is logged and left for the
 * next run. Every write names the row's state again, so two runs at once
 * (two api-server replicas) do nothing twice and a sign-up a person claims
 * in between is left alone.
 */

const log = logger.child({ component: "agent-signup-retention" });

const HOUR_MS = 60 * 60 * 1000;

/** Rows one read takes at most. A test passes a smaller number. */
const BATCH = 200;

export interface SignupRetentionRun {
  /** Unclaimed sign-ups whose week was over, deleted with their account. */
  unclaimedEnded: number;
  /** Unclaimed accounts deleted for a sign-up that was claimed. */
  claimedSettled: number;
  /** Claimed sign-ups whose row was deleted after its 30 days. */
  claimedDeleted: number;
}

const accountOf = {
  id: true,
  organizationId: true,
  placeholderUserId: true,
} satisfies Prisma.SignupSelect;

type SignupAccount = Prisma.SignupGetPayload<{ select: typeof accountOf }>;

/**
 * Runs `each` over every sign-up `where` selects, a batch at a time by id.
 * By id and not "until none is left": a row `each` could not finish stays
 * selected, and is passed over until the next run. Answers how many `each`
 * said it did.
 */
const forEachSignup = async (
  where: Prisma.SignupWhereInput,
  batch: number,
  each: (row: SignupAccount) => Promise<boolean>,
): Promise<number> => {
  let done = 0;
  let after: string | undefined;
  for (;;) {
    const page = await db.signup.findMany({
      where: { ...where, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: "asc" },
      select: accountOf,
      take: batch,
    });
    for (const row of page) {
      try {
        if (await each(row)) done += 1;
      } catch (err) {
        log.warn(
          { err, signupId: row.id },
          "a sign-up was not cleaned up: the next run tries again",
        );
      }
    }
    if (page.length < batch) return done;
    after = page[page.length - 1]?.id;
  }
};

/** One run of the hourly clean-up. */
export const runSignupRetention = async (
  now: Date = new Date(),
  batch: number = BATCH,
): Promise<SignupRetentionRun> => {
  const unclaimedEnded = await forEachSignup(
    { status: "unclaimed", expiresAt: { lte: now } },
    batch,
    endUnclaimedSignup,
  );
  const claimedSettled = await forEachSignup(
    { status: "claimed", organizationId: { not: null } },
    batch,
    async (row) => {
      await settleClaimedSignup(row);
      return true;
    },
  );
  // Only a row that names no account any more: one the pass above could
  // not settle is kept, so its account is never lost sight of.
  const { count: claimedDeleted } = await db.signup.deleteMany({
    where: {
      status: "claimed",
      expiresAt: { lte: now },
      organizationId: null,
    },
  });
  await deleteStaleSignupCounters(db, now);
  return { unclaimedEnded, claimedSettled, claimedDeleted };
};

/**
 * The hourly clean-up, started once by the api-server: shortly after boot,
 * then every hour. It runs in every build, one that takes no sign-ups
 * too: an account made by a build that took them still ends on its day.
 * Timers are unref'd so they never hold the process. The log line holds
 * counts only.
 */
export const startSignupRetention = (): (() => void) => {
  const run = () =>
    runSignupRetention()
      .then((counts) => {
        if (
          counts.unclaimedEnded > 0 ||
          counts.claimedSettled > 0 ||
          counts.claimedDeleted > 0
        ) {
          log.info(counts, "agent sign-ups cleaned up");
        }
      })
      .catch((err: unknown) =>
        log.error({ err }, "the agent sign-up clean-up failed"),
      );
  const first = setTimeout(run, 150_000);
  first.unref();
  const interval = setInterval(run, HOUR_MS);
  interval.unref();
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
};
