/**
 * A pg proof file's own database pool. Kept apart from pg-proof.ts, which
 * the vitest config itself imports and so cannot import vitest.
 */
import { vi } from "vitest";
import type { LockWaitQuerier } from "./pg-proof.js";

/**
 * Gives the calling file its own database client with a pool of `size`
 * connections, and returns that client. Without it the file shares
 * whatever client an earlier file in the fork left, whose pool is the
 * runner's core count (3 on CI, 8 or more on a laptop). A race proof that
 * holds connections while it waits then passes locally and starves on CI.
 * Call it in `beforeAll` before importing anything that reads the client,
 * and call the returned `release` in `afterAll`.
 */
export const useOwnPool = async (
  url: string,
  size: number,
): Promise<{
  db: typeof import("@onecli/db").db;
  release: () => Promise<void>;
}> => {
  const cached = globalThis as { prisma?: { $disconnect(): Promise<void> } };
  await cached.prisma?.$disconnect();
  delete cached.prisma;
  vi.resetModules();
  const pooled = new URL(url);
  pooled.searchParams.set("connection_limit", String(size));
  process.env.DATABASE_URL = pooled.toString();
  const { db } = await import("@onecli/db");
  return {
    db,
    release: async () => {
      await db.$disconnect();
      // The next file makes its own client, with the pool it asks for.
      delete (globalThis as { prisma?: unknown }).prisma;
    },
  };
};

/**
 * How long `calls` short sleeps take when sent at once, in ms. A pool of
 * `n` answers `n` of them in one round (about 400 ms) and `n + 1` in two.
 */
export const concurrentSleepMs = async (
  db: { $queryRawUnsafe: LockWaitQuerier["$queryRawUnsafe"] },
  calls: number,
): Promise<number> => {
  const started = Date.now();
  await Promise.all(
    Array.from({ length: calls }, () =>
      db.$queryRawUnsafe("SELECT 1 FROM pg_sleep(0.4)"),
    ),
  );
  return Date.now() - started;
};
