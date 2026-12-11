import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which vaults an organization rule may name: every vault of the
 * organization, and no other. The read is fenced by the organization, so
 * another organization's vault answers like an unknown one.
 */

const links = vi.hoisted(() => ({
  rows: [] as { vaultId: string; profileId: string }[],
  where: undefined as unknown,
}));
vi.mock("@onecli/db", () => ({
  db: {
    accessProfileVault: {
      findMany: vi.fn(async (args: { where: unknown }) => {
        links.where = args.where;
        return links.rows;
      }),
    },
  },
}));

const { FOREIGN_VAULT_MESSAGE, profileIdsOfVaults } =
  await import("./rule-vault-identities");

const link = (vaultId: string) => ({
  vaultId,
  profileId: `profile-${vaultId}`,
});

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => (error as Error).message,
  );

beforeEach(() => {
  links.rows = [];
  links.where = undefined;
});

describe("profileIdsOfVaults", () => {
  it("answers each vault's profile, in the order given", async () => {
    links.rows = [link("v2"), link("v1")];
    expect(await profileIdsOfVaults("org", ["v1", "v2", "v1"])).toEqual([
      "profile-v1",
      "profile-v2",
    ]);
  });

  it("reads the links inside the organization only", async () => {
    links.rows = [link("v1")];
    await profileIdsOfVaults("org", ["v1"]);
    expect(links.where).toEqual({
      vaultId: { in: ["v1"] },
      organizationId: "org",
    });
  });

  it("refuses the whole write when one id is no vault of the organization", async () => {
    links.rows = [link("v1")];
    expect(await refusal(profileIdsOfVaults("org", ["v1", "nope"]))).toBe(
      FOREIGN_VAULT_MESSAGE,
    );
  });

  it("asks nothing for no vault", async () => {
    expect(await profileIdsOfVaults("org", [])).toEqual([]);
  });
});
