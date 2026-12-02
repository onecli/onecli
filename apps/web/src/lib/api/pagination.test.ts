import { describe, expect, it, vi } from "vitest";
import { findInPages } from "./pagination";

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
