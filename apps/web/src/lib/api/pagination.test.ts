import { describe, expect, it, vi } from "vitest";
import { fetchAllPages, findInPages } from "./pagination";

/** Pages of numbers, with a cursor to the next until the last. */
const pages = (...all: number[][]) =>
  vi.fn(async (cursor: string | null) => {
    const index = cursor === null ? 0 : Number(cursor);
    return {
      data: all[index] ?? [],
      nextCursor: index + 1 < all.length ? String(index + 1) : null,
    };
  });

describe("findInPages", () => {
  it("answers the first match and reads no page after it", async () => {
    const fetchPage = pages([1, 2], [3, 4], [5]);
    expect(await findInPages(fetchPage, (n) => n > 2, 4)).toBe(3);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it("stops at the last page with no match", async () => {
    const fetchPage = pages([1], [2]);
    expect(await findInPages(fetchPage, (n) => n > 9, 4)).toBeNull();
    expect(fetchPage.mock.calls.map(([cursor]) => cursor)).toEqual([null, "1"]);
  });

  it("reads at most maxPages, however long the list", async () => {
    const fetchPage = pages([1], [2], [3], [4], [5], [6]);
    expect(await findInPages(fetchPage, (n) => n === 6, 4)).toBeNull();
    expect(fetchPage).toHaveBeenCalledTimes(4);
  });
});

/** The same pages, read the way `fetchAllPages` asks: no cursor at first. */
const pagesFrom = (...all: number[][]) =>
  vi.fn(async (cursor?: string) => {
    const index = cursor === undefined ? 0 : Number(cursor);
    return {
      data: all[index] ?? [],
      nextCursor: index + 1 < all.length ? String(index + 1) : null,
    };
  });

describe("fetchAllPages", () => {
  it("reads every page into one list, in order, each with the cursor before it", async () => {
    const fetchPage = pagesFrom([1, 2], [3], [4, 5]);
    expect(await fetchAllPages(fetchPage)).toEqual([1, 2, 3, 4, 5]);
    expect(fetchPage.mock.calls.map(([cursor]) => cursor)).toEqual([
      undefined,
      "1",
      "2",
    ]);
  });

  it("reads one page when there is no next cursor", async () => {
    const fetchPage = pagesFrom([1, 2]);
    expect(await fetchAllPages(fetchPage)).toEqual([1, 2]);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("reads no page after the one that reaches maxItems", async () => {
    const fetchPage = pagesFrom([1, 2], [3, 4], [5, 6], [7, 8]);
    expect(await fetchAllPages(fetchPage, 3)).toEqual([1, 2, 3, 4]);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });
});
