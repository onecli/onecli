import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which vaults an organization rule may name. Another person's personal
 * vault answers like an unknown one, so a refusal never tells which id is
 * one. The caller's own personal vault is refused in its own words.
 */

const links = vi.hoisted(() => ({
  rows: [] as {
    vaultId: string;
    profileId: string;
    vault: { personalUserId: string | null };
  }[],
}));
vi.mock("@onecli/db", () => ({
  db: {
    accessProfileVault: {
      findMany: vi.fn(async () => links.rows),
    },
  },
}));

const {
  FOREIGN_VAULT_MESSAGE,
  PERSONAL_VAULT_RULE_MESSAGE,
  profileIdsOfVaults,
} = await import("./rule-vault-identities");

const link = (vaultId: string, personalUserId: string | null = null) => ({
  vaultId,
  profileId: `profile-${vaultId}`,
  vault: { personalUserId },
});

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => (error as Error).message,
  );

beforeEach(() => {
  links.rows = [];
});

describe("profileIdsOfVaults", () => {
  it("answers each vault's profile, in the order given", async () => {
    links.rows = [link("v2"), link("v1")];
    expect(await profileIdsOfVaults("org", "me", ["v1", "v2", "v1"])).toEqual([
      "profile-v1",
      "profile-v2",
    ]);
  });

  it("refuses another person's personal vault exactly as an unknown id", async () => {
    links.rows = [link("v1"), link("anns", "ann")];
    const theirs = await refusal(
      profileIdsOfVaults("org", "me", ["v1", "anns"]),
    );
    links.rows = [link("v1")];
    const unknown = await refusal(
      profileIdsOfVaults("org", "me", ["v1", "nope"]),
    );
    expect(theirs).toBe(FOREIGN_VAULT_MESSAGE);
    expect(unknown).toBe(theirs);
  });

  it("refuses the caller's own personal vault, saying why", async () => {
    links.rows = [link("mine", "me")];
    expect(await refusal(profileIdsOfVaults("org", "me", ["mine"]))).toBe(
      PERSONAL_VAULT_RULE_MESSAGE,
    );
  });

  it("asks nothing for no vault", async () => {
    expect(await profileIdsOfVaults("org", "me", [])).toEqual([]);
  });
});
