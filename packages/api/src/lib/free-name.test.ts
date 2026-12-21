import { describe, expect, it } from "vitest";
import { firstUntakenName } from "./free-name";

const takenFrom = (names: string[]) => async (name: string) =>
  names.includes(name);

describe("a numbered name", () => {
  it("is the name itself when it is free", async () => {
    expect(await firstUntakenName("Muse", 64, takenFrom([]))).toBe("Muse");
  });

  it("takes the first free number after it", async () => {
    expect(
      await firstUntakenName("Muse", 64, takenFrom(["Muse", "Muse (2)"])),
    ).toBe("Muse (3)");
  });

  it("cuts the name, never the number, to fit", async () => {
    expect(await firstUntakenName("abcdefgh", 8, takenFrom(["abcdefgh"]))).toBe(
      "abcd (2)",
    );
    // A space left at the cut is dropped.
    expect(await firstUntakenName("ab cdefg", 7, takenFrom(["ab cdef"]))).toBe(
      "ab (2)",
    );
  });

  it("gives up after twenty tries", async () => {
    expect(await firstUntakenName("Muse", 64, async () => true)).toBeNull();
  });
});
