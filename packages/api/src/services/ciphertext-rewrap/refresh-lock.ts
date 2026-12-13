import type { Prisma } from "@onecli/db";

/**
 * The gateway's lock on one app connection's stored credentials.
 *
 * The gateway takes it for the whole of a token refresh: it reads the
 * stored value, asks the provider, and stores the new token only over the
 * exact value it read (`lock_app_connection_refresh` and
 * `replace_app_connection_credentials` in `apps/gateway/crates/db`). A
 * rewrite of the row in between would make that write miss, and the
 * gateway would drop a token the provider has already issued.
 *
 * So the re-encrypt pass rewrites a connection only while it holds the
 * same lock. It never waits for it: a row whose lock is taken is being
 * refreshed right now, and the next run takes it.
 *
 * The lock's name is a twin of the Rust side, which hashes
 * `'app-connection-refresh:' || <connection id>`. `refresh-lock.test.ts`
 * reads the Rust file to prove the two match.
 */
export const REFRESH_LOCK_PREFIX = "app-connection-refresh:";

/**
 * Take the lock for the length of the transaction, if it is free. False
 * when another session holds it. Released by the commit or the rollback.
 */
export const tryRefreshLock = async (
  tx: Prisma.TransactionClient,
  connectionId: string,
): Promise<boolean> => {
  const name = `${REFRESH_LOCK_PREFIX}${connectionId}`;
  const [row] = await tx.$queryRaw<{ locked: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${name}::text, 0))
      AS locked`;
  return row?.locked === true;
};
