import { describe, expect, it } from "vitest";
import { VAULT_COLORS, nextVaultColor, vaultColorOf } from "./vault-colors";

describe("nextVaultColor", () => {
  it("gives an organization's first six vaults six different colours", () => {
    const used: string[] = [];
    for (let n = 0; n < 6; n += 1) used.push(nextVaultColor(used));
    expect(new Set(used).size).toBe(6);
    expect(used).toEqual([...VAULT_COLORS]);
    // The seventh starts the six again.
    expect(nextVaultColor(used)).toBe(VAULT_COLORS[0]);
  });

  it("gives next the colour a deleted vault freed", () => {
    const used = VAULT_COLORS.filter((color) => color !== "plum");
    expect(nextVaultColor(used)).toBe("plum");
  });

  it("does not count a row with no colour, or with a name it does not know", () => {
    expect(nextVaultColor([null, undefined, "teal", "navy"])).toBe("steel");
  });
});

describe("vaultColorOf", () => {
  it("answers the stored colour, or the first for a row with none", () => {
    expect(vaultColorOf("wine")).toBe("wine");
    expect(vaultColorOf(null)).toBe("navy");
    expect(vaultColorOf("teal")).toBe("navy");
  });
});
