import { describe, expect, it } from "vitest";
import { vaultInitials } from "./vault-tile";

describe("vaultInitials", () => {
  it("takes the first letters of two words, or two of one word, as the mock", () => {
    expect(vaultInitials("Model keys")).toBe("Mk");
    expect(vaultInitials("model keys")).toBe("Mk");
    expect(vaultInitials("Data Ops")).toBe("Do");
    expect(vaultInitials("  staging  ")).toBe("St");
    expect(vaultInitials("STAGING")).toBe("St");
    expect(vaultInitials("Engineering team west")).toBe("Et");
  });

  it("draws ? for a name with no letters, and + as given", () => {
    expect(vaultInitials("")).toBe("?");
    expect(vaultInitials("   ")).toBe("?");
    expect(vaultInitials("+")).toBe("+");
  });
});
