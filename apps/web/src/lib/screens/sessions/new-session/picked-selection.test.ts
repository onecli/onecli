import { describe, expect, it } from "vitest";
import { pickedSelection } from "./picked-selection";

const all = [{ id: "a" }, { id: "b" }];

describe("pickedSelection", () => {
  it("is every service when the whole list was read and all are ticked", () => {
    expect(pickedSelection(new Set(["a", "b"]), all, true)).toBeNull();
  });

  it("keeps the ids when the list was cut short, even with all of it ticked", () => {
    const next = new Set(["a", "b"]);
    expect(pickedSelection(next, all, false)).toBe(next);
  });

  it("keeps the ids when one is not ticked", () => {
    const next = new Set(["a"]);
    expect(pickedSelection(next, all, true)).toBe(next);
  });
});
