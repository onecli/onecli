import { describe, expect, it } from "vitest";
import { vaultInitials } from "./vault-tile";

describe("vaultInitials", () => {
  it("takes the first letter of the name, upper case", () => {
    expect(vaultInitials("Model keys")).toBe("M");
    expect(vaultInitials("model keys")).toBe("M");
    expect(vaultInitials("Data Ops")).toBe("D");
    expect(vaultInitials("  staging  ")).toBe("S");
    expect(vaultInitials("STAGING")).toBe("S");
  });

  it("draws ? for a name with no letters, and + as given", () => {
    expect(vaultInitials("")).toBe("?");
    expect(vaultInitials("   ")).toBe("?");
    expect(vaultInitials("+")).toBe("+");
  });
});
