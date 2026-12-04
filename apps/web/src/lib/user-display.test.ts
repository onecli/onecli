import { describe, expect, it } from "vitest";
import { firstName, getInitials } from "./user-display";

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

describe("firstName", () => {
  it("is the first word of the name, else of the email's local part", () => {
    expect(firstName("Dana Cohen", "d@x.test")).toBe("Dana");
    expect(firstName("  Avi  ", "a@x.test")).toBe("Avi");
    expect(firstName(null, "sam@acme.example")).toBe("sam");
    expect(firstName("   ", "sam@acme.example")).toBe("sam");
  });

  it("reads a name that is an email as the email", () => {
    expect(firstName("sam@acme.example", null)).toBe("sam");
  });

  it("is null with neither", () => {
    expect(firstName(null, null)).toBeNull();
    expect(firstName("", "")).toBeNull();
    expect(firstName(undefined, undefined)).toBeNull();
  });
});
