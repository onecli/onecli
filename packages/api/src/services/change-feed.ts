import { logger } from "../lib/logger";
import type { ChangeHub } from "./change-hub";
import { usableVaultsAmong, type VaultCaller } from "./vault-service";

/**
 * One open change stream: what its caller is told, and when.
 *
 * A notice says where to read again and nothing of what is there. Its
 * vault ids are ones the caller can list anyway, and each notice is checked
 * against the database as it is sent, by the fence every vault read uses
 * (`usableVaultsAmong`). The sign-in itself is checked when the stream
 * opens and again each time it is reopened: a stream ends by itself after
 * a few minutes (`lib/openapi/changes.ts`).
 */

/** What a stream tells its reader. */
export type ChangeNotice =
  /** Requests were made on these vaults, or a held one was answered. */
  | { event: "activity"; vaultIds: string[] }
  /** Notices may have been missed: read again whatever is shown. */
  | { event: "resync" };

/**
 * How long a first signal waits for its neighbours, so the vaults of one
 * burst go out in one notice.
 */
export const NOTICE_SETTLE_MS = 250;
/**
 * The least time between two notices of one stream, and between two checks
 * of its caller's vaults. A reader reads several lists again for each
 * notice, so a busy vault costs a few reads every two seconds, not a few
 * for every request.
 */
export const NOTICE_INTERVAL_MS = 2_000;
/** More vaults than this in one notice are told as a resync. */
export const NOTICE_VAULTS_MAX = 100;
/**
 * The most vaults one stream keeps between two notices. Each is checked
 * before any is given up, so a vault the caller can use is heard however
 * many it cannot use signalled first. A signal past this is dropped: it
 * bounds the stream's memory and its checks.
 */
export const NOTICE_QUEUE_MAX = NOTICE_VAULTS_MAX * 10;
/**
 * The most streams one person holds open on one API process. A dashboard
 * holds one for each tab on show. Each process counts its own.
 */
export const STREAMS_PER_PERSON = 8;

const log = logger.child({ component: "change-feed" });

const seats = new Map<string, number>();

/**
 * Takes one of a person's seats: the answer gives it back, once. `null`
 * when all of them are taken.
 */
export const takeSeat = (userId: string): (() => void) | null => {
  const taken = seats.get(userId) ?? 0;
  if (taken >= STREAMS_PER_PERSON) return null;
  seats.set(userId, taken + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (seats.get(userId) ?? 1) - 1;
    if (left > 0) seats.set(userId, left);
    else seats.delete(userId);
  };
};

export interface ChangeFeed {
  /** Stops hearing. Nothing is sent after it. */
  close(): void;
}

/**
 * Starts a caller's feed and hands each notice to `send`. The first one is
 * a resync, sent at once: what the caller read before the feed began may
 * have changed since.
 *
 * A notice that cannot be checked, or cannot be sent, is dropped: nothing
 * is told that was not checked. The caller's lists are then no older than
 * they were without the stream.
 */
export const openChangeFeed = (
  hub: ChangeHub,
  caller: VaultCaller,
  send: (notice: ChangeNotice) => Promise<void>,
): ChangeFeed => {
  /** The vaults to tell of next, up to `NOTICE_QUEUE_MAX`. */
  const changed = new Set<string>();
  let resyncDue = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sending = false;
  /** When the last notice was made, sent or not. */
  let madeAt = Number.NEGATIVE_INFINITY;
  let closed = false;

  /** The next notice, with what it tells of taken off the list. */
  const nextNotice = async (): Promise<ChangeNotice | null> => {
    if (resyncDue) {
      resyncDue = false;
      changed.clear();
      return { event: "resync" };
    }
    const vaultIds = [...changed];
    changed.clear();
    const tooMany = vaultIds.length > NOTICE_VAULTS_MAX;
    // Checked in batches, so no query names more vaults than a notice
    // holds, and every vault kept is checked: one the caller can use is
    // never lost behind a hundred it cannot.
    const usable: string[] = [];
    for (let at = 0; at < vaultIds.length; at += NOTICE_VAULTS_MAX) {
      // Its reader went away while a batch was checked: ask no more.
      if (closed) return null;
      usable.push(
        ...(await usableVaultsAmong(
          caller,
          vaultIds.slice(at, at + NOTICE_VAULTS_MAX),
        )),
      );
      // A resync names no vault: one the caller can use is enough.
      if (tooMany && usable.length) break;
    }
    if (!usable.length) return null;
    return tooMany
      ? { event: "resync" }
      : { event: "activity", vaultIds: usable };
  };

  const flush = async (): Promise<void> => {
    timer = null;
    sending = true;
    try {
      const notice = await nextNotice();
      if (notice && !closed) await send(notice);
    } catch {
      log.warn("a change notice was dropped");
    } finally {
      madeAt = Date.now();
      sending = false;
      schedule();
    }
  };

  /** One flush at a time, never sooner than the last one allows. */
  const schedule = (): void => {
    if (closed || sending || timer !== null) return;
    if (!resyncDue && changed.size === 0) return;
    timer = setTimeout(
      () => void flush(),
      Math.max(NOTICE_SETTLE_MS, madeAt + NOTICE_INTERVAL_MS - Date.now()),
    );
  };

  const unsubscribe = hub.subscribe(caller.organizationId, {
    vaultChanged: (vaultId) => {
      // A resync already says "everything": no vault adds to it.
      if (resyncDue || changed.has(vaultId)) return;
      // Bound both memory and the authorization checks. Excess signals are
      // dropped rather than announcing activity nobody may see.
      if (changed.size >= NOTICE_QUEUE_MAX) return;
      changed.add(vaultId);
      schedule();
    },
    resync: () => {
      resyncDue = true;
      schedule();
    },
  });
  void flush();

  return {
    close: () => {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
    },
  };
};
