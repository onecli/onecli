import { describe, expect, it } from "vitest";
import type { Vault } from "@/lib/api/v2-vaults";
import { firstVaultPick } from "./vault-pick";

const vault = (id: string, createdByYou: boolean, createdAt: string) =>
  ({ id, createdByYou, createdAt }) as Vault;

describe("the vault a connect link's pick starts on", () => {
  it("the oldest vault the person made", () => {
    expect(
      firstVaultPick([
        vault("shared", false, "2026-01-01"),
        vault("new", true, "2026-03-01"),
        vault("old", true, "2026-02-01"),
      ]),
    ).toBe("old");
  });

  it("else the first they can use, else none", () => {
    expect(firstVaultPick([vault("shared", false, "2026-01-01")])).toBe(
      "shared",
    );
    expect(firstVaultPick([])).toBe("");
  });
});
