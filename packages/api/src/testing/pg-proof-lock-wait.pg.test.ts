import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  backendPid,
  deferred,
  proofDatabaseUrl,
  waitForBlockedBy,
  waitForLockWaiters,
} from "./pg-proof.js";
import { useOwnPool } from "./pg-own-pool.js";

/**
 * `waitForBlockedBy` waits on the lock itself, on REAL PostgreSQL.
 *
 * A race proof must know that ITS loser is parked on ITS holder's lock. A
 * backend parked on some other lock (another test's, another suite's,
 * another run on the same server) must not count, or the proof goes on
 * before its own call is blocked.
 */
const PROOF_URL = proofDatabaseUrl();

// Two advisory lock keys of this file only.
const OURS = 771_000_001;
const FOREIGN = 771_000_002;

describe.skipIf(!PROOF_URL)("waiting on a lock (real PostgreSQL)", () => {
  let db: Awaited<ReturnType<typeof useOwnPool>>["db"];
  let release: () => Promise<void>;

  beforeAll(async () => {
    ({ db, release } = await useOwnPool(PROOF_URL ?? "", 6));
  });

  afterAll(async () => {
    await release();
  });

  /** A transaction that holds `key` until `mayGo`. Answers its backend. */
  const hold = (key: number) => {
    const holds = deferred();
    const mayGo = deferred();
    let pid = 0;
    const done = db.$transaction(async (tx) => {
      pid = await backendPid(tx);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key}::bigint)`;
      holds.release();
      await mayGo.promise;
    });
    return { holds: holds.promise.then(() => pid), go: mayGo.release, done };
  };

  /** A transaction that waits for `key`. */
  const waitFor = (key: number) =>
    db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key}::bigint)`;
    });

  it("a backend parked on another lock does not count", async () => {
    const ours = hold(OURS);
    const foreign = hold(FOREIGN);
    const oursPid = await ours.holds;
    const foreignPid = await foreign.holds;
    // Someone else's loser, parked on someone else's lock.
    const stranger = waitFor(FOREIGN);
    try {
      await waitForBlockedBy(db, foreignPid);
      // The old wait is satisfied by the stranger: nothing waits on OURS.
      await expect(
        waitForLockWaiters(db, { queryLike: "%pg_advisory_xact_lock%" }),
      ).resolves.toBeUndefined();
      // The wait on the lock itself is not.
      await expect(
        waitForBlockedBy(db, oursPid, { timeoutMs: 300 }),
      ).rejects.toThrow(/came to wait on the lock of backend/);
    } finally {
      ours.go();
      foreign.go();
      await Promise.all([ours.done, foreign.done, stranger]);
    }
  });

  it("resolves when a backend waits on the holder's lock, and counts them", async () => {
    const ours = hold(OURS);
    const oursPid = await ours.holds;
    const first = waitFor(OURS);
    const second = waitFor(OURS);
    try {
      await waitForBlockedBy(db, oursPid, { count: 2 });
      await expect(
        waitForBlockedBy(db, oursPid, { count: 3, timeoutMs: 300 }),
      ).rejects.toThrow(/no 3 backend/);
    } finally {
      ours.go();
      await Promise.all([ours.done, first, second]);
    }
  });
});
