import { describe, expect, it } from "vitest";
import { freeVaultName, sameNamedVault, vaultCounts } from "./vault-words";

describe("vaultCounts", () => {
  it("counts active sessions in the Overview's word", () => {
    expect(vaultCounts({ serviceCount: 5, sessionCount: 2 })).toBe(
      "5 services · 2 active sessions",
    );
    expect(vaultCounts({ serviceCount: 1, sessionCount: 1 })).toBe(
      "1 service · 1 active session",
    );
  });
});

describe("sameNamedVault", () => {
  it("finds a vault with the name in any case, as it is written there", () => {
    expect(sameNamedVault(" production ", ["Staging", "Production"])).toBe(
      "Production",
    );
    expect(sameNamedVault("Ops", ["Staging"])).toBeNull();
    expect(sameNamedVault("  ", [""])).toBeNull();
  });
});

describe("freeVaultName", () => {
  it("keeps a name no vault has", () => {
    expect(freeVaultName("Engineering", ["Research"])).toBe("Engineering");
  });

  it("offers the next free number for a taken name, any case", () => {
    expect(freeVaultName("Engineering", ["engineering"])).toBe("Engineering 2");
    expect(
      freeVaultName(" Engineering ", ["Engineering", "Engineering 2"]),
    ).toBe("Engineering 3");
  });
});
