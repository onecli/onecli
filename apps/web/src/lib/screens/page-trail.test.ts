import { describe, expect, it } from "vitest";
import {
  FIRST_PAGE_TRAIL,
  pagePlace,
  pageRange,
  trailAfterNext,
} from "./page-trail";

describe("page trail", () => {
  it("the first page has no page before it", () => {
    expect(pagePlace(FIRST_PAGE_TRAIL, null)).toEqual({
      page: 1,
      previous: undefined,
    });
    // Whatever was walked before, no cursor is the first page.
    expect(pagePlace([null, "c2", "c3"], null).page).toBe(1);
  });

  it("walks forward and knows the way back", () => {
    const two = trailAfterNext(FIRST_PAGE_TRAIL, null, "c2");
    expect(two).toEqual([null, "c2"]);
    expect(pagePlace(two, "c2")).toEqual({ page: 2, previous: null });

    const three = trailAfterNext(two, "c2", "c3");
    expect(three).toEqual([null, "c2", "c3"]);
    expect(pagePlace(three, "c3")).toEqual({ page: 3, previous: "c2" });
    // Back on page 2 (the browser's back button), the way back is intact.
    expect(pagePlace(three, "c2")).toEqual({ page: 2, previous: null });
  });

  it("drops the pages after the one stepped from, when the list has moved", () => {
    const trail = [null, "c2", "c3"];
    expect(trailAfterNext(trail, "c2", "c3-new")).toEqual([
      null,
      "c2",
      "c3-new",
    ]);
    expect(trailAfterNext(trail, null, "c2-new")).toEqual([null, "c2-new"]);
  });

  it("does not number a page opened from a link, nor the one after it", () => {
    expect(pagePlace(FIRST_PAGE_TRAIL, "cX")).toEqual({
      page: null,
      previous: undefined,
    });
    const after = trailAfterNext(FIRST_PAGE_TRAIL, "cX", "cY");
    expect(after).toEqual(FIRST_PAGE_TRAIL);
    expect(pagePlace(after, "cY").page).toBeNull();
  });

  it("says which rows a page shows, and never a total", () => {
    expect(pageRange(1, 50, 50)).toBe("1 to 50");
    expect(pageRange(2, 50, 50)).toBe("51 to 100");
    expect(pageRange(3, 50, 7)).toBe("101 to 107");
    expect(pageRange(2, 50, 1)).toBe("51");
    expect(pageRange(null, 50, 50)).toBeNull();
    expect(pageRange(1, 50, 0)).toBeNull();
  });
});
