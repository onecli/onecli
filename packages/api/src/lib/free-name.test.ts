import { describe, expect, it } from "vitest";
import { firstFreeName, firstUntakenName } from "./free-name";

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

describe("firstFreeName", () => {
  it("is the name itself when nothing holds it", () => {
    expect(firstFreeName("Anthropic API key", new Set())).toBe(
      "Anthropic API key",
    );
  });

  it("counts on from 2, past every name already taken", () => {
    expect(
      firstFreeName(
        "Anthropic API key",
        new Set(["Anthropic API key", "Anthropic API key 2"]),
      ),
    ).toBe("Anthropic API key 3");
  });

  it("takes a gap left by a deleted name", () => {
    expect(
      firstFreeName(
        "OpenAI API key",
        new Set(["OpenAI API key", "OpenAI API key 3"]),
      ),
    ).toBe("OpenAI API key 2");
  });

  it("is not held by a longer name that only starts the same", () => {
    expect(
      firstFreeName("OpenAI API key", new Set(["OpenAI API key (old)"])),
    ).toBe("OpenAI API key");
  });
});
