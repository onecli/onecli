import { hashCredential } from "./credentials";
import { logger } from "./logger";

/**
 * What a stored key records when it is used: the moment, and its hash under
 * the current pepper. One copy for every table of keys (a person's managing
 * keys, an identity's auth keys). Both writes run in the background and
 * never fail the call that used the key.
 */

/** `lastUsedAt` is written at most once a minute per row. */
const LAST_USED_EVERY_MS = 60 * 1000;

/** A table whose rows record when they were last used. */
interface UsedTable {
  updateMany: (args: {
    where: {
      id: string;
      OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: Date } }];
    };
    data: { lastUsedAt: Date };
  }) => PromiseLike<unknown>;
}

/** A table whose rows hold a credential's hash. */
interface HashedTable {
  updateMany: (args: {
    where: { id: string; secretHash: string };
    data: { secretHash: string };
  }) => PromiseLike<unknown>;
}

export const touchLastUsed = (table: UsedTable, id: string, now: Date) => {
  void Promise.resolve(
    table.updateMany({
      where: {
        id,
        OR: [
          { lastUsedAt: null },
          { lastUsedAt: { lt: new Date(now.getTime() - LAST_USED_EVERY_MS) } },
        ],
      },
      data: { lastUsedAt: now },
    }),
  ).catch((err: unknown) => {
    logger.warn({ err, id }, "could not record key use");
  });
};

/**
 * A key that verified under an old pepper gets its hash rewritten under the
 * current one. The update is pinned to the old hash, so a key revoked or
 * rehashed meanwhile is left alone. Once every key in use is rehashed, the
 * old pepper value can be dropped.
 */
export const rehashUnderCurrentPepper = (
  table: HashedTable,
  id: string,
  oldHash: string,
  token: string,
) => {
  void Promise.resolve(
    table.updateMany({
      where: { id, secretHash: oldHash },
      data: { secretHash: hashCredential(token) },
    }),
  ).catch((err: unknown) => {
    logger.warn({ err, id }, "could not rehash key");
  });
};
