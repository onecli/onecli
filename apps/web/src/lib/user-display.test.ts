import { describe, expect, it } from "vitest";
import { getInitials } from "./user-display";

describe("getInitials", () => {
  it("takes the first letters of two words, else two of one word", () => {
    expect(getInitials("Dana Levi", null)).toBe("DL");
    expect(getInitials("dana levi cohen", null)).toBe("DL");
    expect(getInitials("  omer  ", null)).toBe("OM");
  });

  it("reads an email by its local part", () => {
    expect(getInitials("gal.bar@x.io", null)).toBe("GA");
    expect(getInitials(null, "g@x.io")).toBe("G");
    expect(getInitials("", "dl@x.io")).toBe("DL");
  });

  it("falls back to ?", () => {
    expect(getInitials(null, null)).toBe("?");
    expect(getInitials("", "")).toBe("?");
  });
});
