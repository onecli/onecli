import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logs = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("../lib/logger", () => ({ logger: { child: () => logs } }));

const usableVaultsAmong =
  vi.fn<(caller: unknown, vaultIds: readonly string[]) => Promise<string[]>>();
vi.mock("./vault-service", () => ({
  usableVaultsAmong: (caller: unknown, vaultIds: readonly string[]) =>
    usableVaultsAmong(caller, vaultIds),
}));

import {
  NOTICE_INTERVAL_MS,
  NOTICE_SETTLE_MS,
  NOTICE_QUEUE_MAX,
  NOTICE_VAULTS_MAX,
  STREAMS_PER_PERSON,
  openChangeFeed,
  takeSeat,
} from "./change-feed";
import type { ChangeNotice } from "./change-feed";
import type { ChangeHub, ChangeSubscriber } from "./change-hub";

/**
 * One stream's feed: what it tells its caller and when. The rule that
 * matters most is the fence: a notice names only vaults the caller can use
 * at the moment it is sent, and when that cannot be checked nothing is
 * sent.
 */

const CALLER = { userId: "user-1", organizationId: "org-1" };

describe("openChangeFeed", () => {
  let subscriber: ChangeSubscriber | null;
  let subscribedTo: string | null;
  let sent: ChangeNotice[];

  /** A hub that hands the feed's subscriber to the test. */
  const hub: ChangeHub = {
    subscribe: (organizationId, incoming) => {
      subscribedTo = organizationId;
      subscriber = incoming;
      return () => {
        subscriber = null;
      };
    },
  };

  const open = () =>
    openChangeFeed(hub, CALLER, async (notice) => {
      sent.push(notice);
    });

  /** What the hub would call. Throws when the feed has stopped hearing. */
  const heard = (): ChangeSubscriber => {
    if (!subscriber) throw new Error("the feed is not subscribed");
    return subscriber;
  };

  const settle = () => vi.advanceTimersByTimeAsync(0);

  /** Opens a feed and lets its first resync out. */
  const opened = async () => {
    const feed = open();
    await settle();
    sent = [];
    return feed;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    subscriber = null;
    subscribedTo = null;
    sent = [];
    usableVaultsAmong.mockReset();
    // By default the caller can use every vault it is asked about.
    usableVaultsAmong.mockImplementation(async (_caller, ids) => [...ids]);
    for (const log of Object.values(logs)) log.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("hears its caller's organization, and starts with a resync at once", async () => {
    open();
    await settle();
    expect(subscribedTo).toBe("org-1");
    expect(sent).toEqual([{ event: "resync" }]);
    // A resync names no vault, so there is nothing to check.
    expect(usableVaultsAmong).not.toHaveBeenCalled();
  });

  it("tells of a vault that changed, once the caller was checked for it", async () => {
    await opened();
    heard().vaultChanged("vault-1");
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(usableVaultsAmong.mock.calls).toEqual([[CALLER, ["vault-1"]]]);
    expect(sent).toEqual([{ event: "activity", vaultIds: ["vault-1"] }]);
  });

  it("the vaults of one burst go out in one notice, each once", async () => {
    await opened();
    for (const vault of ["vault-1", "vault-2", "vault-1", "vault-2"])
      heard().vaultChanged(vault);
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(sent).toEqual([
      { event: "activity", vaultIds: ["vault-1", "vault-2"] },
    ]);
  });

  it("a quiet stream's first signal waits only for its neighbours", async () => {
    await opened();
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS * 3);
    heard().vaultChanged("vault-1");
    await vi.advanceTimersByTimeAsync(NOTICE_SETTLE_MS - 1);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([{ event: "activity", vaultIds: ["vault-1"] }]);
  });

  it("a busy vault is told of at most once an interval", async () => {
    await opened();
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS * 3);
    heard().vaultChanged("vault-1");
    await vi.advanceTimersByTimeAsync(NOTICE_SETTLE_MS);
    expect(sent).toHaveLength(1);

    // Requests keep coming: nothing more until the interval is over.
    for (let ms = 0; ms < NOTICE_INTERVAL_MS - 100; ms += 100) {
      heard().vaultChanged("vault-1");
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(2);
  });

  it("names only the vaults the caller can use now", async () => {
    await opened();
    usableVaultsAmong.mockResolvedValueOnce(["vault-2"]);
    heard().vaultChanged("vault-1");
    heard().vaultChanged("vault-2");
    heard().vaultChanged("another-organizations-vault");
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(usableVaultsAmong.mock.calls).toEqual([
      [CALLER, ["vault-1", "vault-2", "another-organizations-vault"]],
    ]);
    expect(sent).toEqual([{ event: "activity", vaultIds: ["vault-2"] }]);
  });

  it("says nothing when the caller can use none of them", async () => {
    await opened();
    usableVaultsAmong.mockResolvedValueOnce([]);
    heard().vaultChanged("vault-1");
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS * 2);
    expect(sent).toEqual([]);
  });

  it("checks the caller's vaults at most once an interval, also when nothing was theirs", async () => {
    await opened();
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS * 3);
    usableVaultsAmong.mockResolvedValue([]);
    // A busy organization, none of whose vaults the caller can use.
    for (let ms = 0; ms < NOTICE_INTERVAL_MS * 3; ms += 100) {
      heard().vaultChanged(`vault-${ms}`);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(usableVaultsAmong.mock.calls.length).toBeLessThanOrEqual(4);
    expect(sent).toEqual([]);
  });

  it("when the caller cannot be checked, nothing is sent: not the vaults, and not a resync", async () => {
    await opened();
    usableVaultsAmong.mockRejectedValueOnce(new Error("the database is away"));
    heard().vaultChanged("vault-1");
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS * 2);
    expect(sent).toEqual([]);
    expect(logs.warn).toHaveBeenCalledOnce();

    // The next change is checked and told as usual.
    heard().vaultChanged("vault-2");
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(sent).toEqual([{ event: "activity", vaultIds: ["vault-2"] }]);
  });

  it("a change that arrives while a notice is being checked goes out in the next one", async () => {
    await opened();
    let answer: (ids: string[]) => void = () => undefined;
    usableVaultsAmong.mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          answer = resolve;
        }),
    );
    heard().vaultChanged("vault-1");
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    // The check is on its way. Another vault changes meanwhile.
    heard().vaultChanged("vault-2");
    answer(["vault-1"]);
    await settle();
    expect(sent).toEqual([{ event: "activity", vaultIds: ["vault-1"] }]);

    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(sent).toEqual([
      { event: "activity", vaultIds: ["vault-1"] },
      { event: "activity", vaultIds: ["vault-2"] },
    ]);
  });

  it("more vaults than a notice holds are told as a resync after authorization", async () => {
    await opened();
    for (let n = 0; n <= NOTICE_VAULTS_MAX; n += 1)
      heard().vaultChanged(`vault-${n}`);
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(sent).toEqual([{ event: "resync" }]);
    expect(usableVaultsAmong).toHaveBeenCalledOnce();
  });

  it("keeps unauthorized overflow silent and bounded", async () => {
    await opened();
    usableVaultsAmong.mockResolvedValue([]);
    for (let n = 0; n < NOTICE_QUEUE_MAX * 3; n += 1)
      heard().vaultChanged(`vault-${n}`);
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(sent).toEqual([]);
    // Every vault kept was checked, in batches no larger than a notice.
    const asked = usableVaultsAmong.mock.calls.map(([, ids]) => ids.length);
    expect(asked.every((count) => count <= NOTICE_VAULTS_MAX)).toBe(true);
    expect(asked.reduce((sum, count) => sum + count, 0)).toBe(NOTICE_QUEUE_MAX);
  });

  it("a vault the caller can use is heard after more than a notice of vaults it cannot", async () => {
    await opened();
    // The caller can use one vault, and it signals last.
    usableVaultsAmong.mockImplementation(async (_caller, ids) =>
      ids.filter((id) => id === "vault-shared"),
    );
    for (let n = 0; n <= NOTICE_VAULTS_MAX; n += 1)
      heard().vaultChanged(`vault-${n}`);
    heard().vaultChanged("vault-shared");
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    // Too many to name, so a resync: it names no vault.
    expect(sent).toEqual([{ event: "resync" }]);
  });

  it("exactly as many vaults as a notice holds are still named", async () => {
    await opened();
    for (let n = 0; n < NOTICE_VAULTS_MAX; n += 1)
      heard().vaultChanged(`vault-${n}`);
    // One of them again: nothing new, so nothing overflows.
    heard().vaultChanged("vault-0");
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ event: "activity" });
  });

  it("a resync from the hub is passed on, and takes the waiting vaults with it", async () => {
    await opened();
    heard().vaultChanged("vault-1");
    heard().resync();
    heard().vaultChanged("vault-2");
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(sent).toEqual([{ event: "resync" }]);
    expect(usableVaultsAmong).not.toHaveBeenCalled();
  });

  it("a notice that could not be sent is dropped, and the feed goes on", async () => {
    let fail = true;
    openChangeFeed(hub, CALLER, async (notice) => {
      if (fail) throw new Error("the reader is gone");
      sent.push(notice);
    });
    await settle();
    expect(logs.warn).toHaveBeenCalledOnce();

    fail = false;
    heard().vaultChanged("vault-1");
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(sent).toEqual([{ event: "activity", vaultIds: ["vault-1"] }]);
  });

  it("once closed it sends nothing, and the hub no longer holds it", async () => {
    const feed = await opened();
    heard().vaultChanged("vault-1");
    feed.close();
    expect(subscriber).toBeNull();
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS * 2);
    expect(sent).toEqual([]);
    expect(usableVaultsAmong).not.toHaveBeenCalled();
  });

  it("closed between two batches of a check, it asks about no more vaults", async () => {
    const feed = await opened();
    let answer: (ids: string[]) => void = () => undefined;
    usableVaultsAmong.mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          answer = resolve;
        }),
    );
    for (let n = 0; n < NOTICE_QUEUE_MAX; n += 1)
      heard().vaultChanged(`vault-${n}`);
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    feed.close();
    // None of the first batch is the caller's: it would go on to the next.
    answer([]);
    await settle();
    expect(usableVaultsAmong).toHaveBeenCalledOnce();
    expect(sent).toEqual([]);
  });

  it("closed while a notice is being checked, that notice is not sent", async () => {
    const feed = await opened();
    let answer: (ids: string[]) => void = () => undefined;
    usableVaultsAmong.mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          answer = resolve;
        }),
    );
    heard().vaultChanged("vault-1");
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    feed.close();
    answer(["vault-1"]);
    await settle();
    expect(sent).toEqual([]);
  });
});

describe("takeSeat", () => {
  /** Every seat a test took, given back after it. */
  let taken: (() => void)[];
  const take = (userId: string): (() => void) | null => {
    const giveBack = takeSeat(userId);
    if (giveBack) taken.push(giveBack);
    return giveBack;
  };

  beforeEach(() => {
    taken = [];
  });
  afterEach(() => {
    for (const giveBack of taken) giveBack();
  });

  it("a person holds no more than their seats, and another person has their own", () => {
    for (let n = 0; n < STREAMS_PER_PERSON; n += 1)
      expect(take("user-1")).not.toBeNull();
    expect(take("user-1")).toBeNull();
    expect(take("user-2")).not.toBeNull();
  });

  it("a seat given back is free again, and giving it back twice frees one", () => {
    const giveBack = [];
    for (let n = 0; n < STREAMS_PER_PERSON; n += 1)
      giveBack.push(take("user-1"));
    giveBack[0]?.();
    giveBack[0]?.();
    expect(take("user-1")).not.toBeNull();
    expect(take("user-1")).toBeNull();
  });
});
