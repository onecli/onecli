import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The name of a person's first vault. `firstVaultName` is the naming law;
 * what is pinned here is the rule ("Dana's vault", a number when taken) and
 * that its output is ALWAYS a valid vault name, so the person can rename
 * around it. And `bootstrapOrganization` makes that one ordinary vault,
 * never a vault named after the org's display name.
 */

interface OrgCreateArgs {
  data: { id: string; name: string; slug: string };
}

interface VaultCreateArgs {
  data: {
    name: string;
    slug: string;
    organizationId: string;
    createdByUserId?: string;
  };
}

const state = vi.hoisted(() => ({
  orgCreates: [] as OrgCreateArgs[],
  vaultCreates: [] as VaultCreateArgs[],
  /** Each write in order, and whether it ran inside the transaction. */
  writes: [] as string[],
  inTransaction: false,
  /** The vaults the organization already has. */
  vaults: [] as { name: string | null; slug: string | null }[],
  /** The name on the person's user row. */
  userName: null as string | null,
}));

// The bootstrap is two writes, the organization and then its vault, and its
// atomicity is the one transaction around them. The plain client here has NO
// `organization.create` and NO `workspace.create`: a regression to a write
// outside the transaction crashes instead of passing silently.
vi.mock("@onecli/db", () => {
  const tx = {
    organization: {
      create: async (args: OrgCreateArgs) => {
        state.orgCreates.push(args);
        state.writes.push(`organization:${state.inTransaction}`);
        return { id: args.data.id };
      },
    },
    user: { findUnique: async () => ({ name: state.userName }) },
    workspace: {
      // The names and slugs the first vault's own must not repeat.
      findMany: async () => state.vaults,
      create: async (args: VaultCreateArgs) => {
        state.vaultCreates.push(args);
        state.writes.push(`vault:${state.inTransaction}`);
        return {
          id: "ws-1",
          name: args.data.name,
          slug: args.data.slug,
          createdAt: new Date(0),
          organizationId: args.data.organizationId,
        };
      },
    },
  };
  return {
    Prisma: { PrismaClientKnownRequestError: class extends Error {} },
    db: {
      $transaction: async (work: (client: typeof tx) => Promise<unknown>) => {
        state.inTransaction = true;
        try {
          return await work(tx);
        } finally {
          state.inTransaction = false;
        }
      },
    },
  };
});

vi.mock("../providers", () => ({
  getNewOrgPolicySeeder: () => ({ seed: async () => {} }),
}));

import { bootstrapOrganization, firstVaultName } from "./organization-service";
import {
  DISPLAY_NAME_MAX_LEN,
  validateDisplayName,
} from "../validations/display-name";

// A bootstrap ends by seeding a first key, and it loads that seed (the
// secret and service graph) lazily, on its first call. That one-time load
// is paid here and never inside the first case that bootstraps.
beforeAll(async () => {
  await import("./test-key-seed");
}, 30_000);

beforeEach(() => {
  state.orgCreates.length = 0;
  state.vaultCreates.length = 0;
  state.writes.length = 0;
  state.vaults = [];
  state.userName = null;
});

describe("firstVaultName", () => {
  it("is the first word of the person's name and 's vault", () => {
    expect(firstVaultName("  Dana Cohen  ", "d@x.com", [])).toBe(
      "Dana's vault",
    );
  });

  it("falls back to the part of the email before the @", () => {
    for (const name of [null, undefined, "   "]) {
      expect(firstVaultName(name, "owner@example.com", [])).toBe(
        "owner's vault",
      );
    }
  });

  it("reads a name that is an email address the same way", () => {
    expect(firstVaultName("owner@example.com", "owner@example.com", [])).toBe(
      "owner's vault",
    );
  });

  it("adds a number when the organization has a vault of that name, compared without case", () => {
    expect(firstVaultName("Dana", "d@x.com", ["DANA'S VAULT"])).toBe(
      "Dana's vault 2",
    );
    expect(
      firstVaultName("Dana", "d@x.com", ["Dana's vault", "dana's vault 2"]),
    ).toBe("Dana's vault 3");
    // Other names, and a vault with none, are not in the way.
    expect(firstVaultName("Dana", "d@x.com", ["Ops", null])).toBe(
      "Dana's vault",
    );
  });

  it("always passes the rules a vault's name is held to", () => {
    const names = [
      firstVaultName("x".repeat(80), "d@x.com", []),
      firstVaultName(null, `${"a".repeat(60)}@example.com`, []),
      firstVaultName("田中太郎", "tanaka@example.jp", []),
      firstVaultName("\u{1F600}".repeat(60), "d@x.com", []),
      firstVaultName(null, "   ", []),
      firstVaultName(null, "@-.", []),
    ];
    for (const name of names) {
      expect({ name, problem: validateDisplayName(name) }).toEqual({
        name,
        problem: null,
      });
      expect(name.length).toBeLessThanOrEqual(DISPLAY_NAME_MAX_LEN);
      // No half of a split pair is left at the end.
      expect(/[\uD800-\uDBFF]$/.test(name)).toBe(false);
    }
  });

  it("survives a person with no name and no usable email", () => {
    expect(firstVaultName(null, "@-.", [])).toBe("Vault");
    expect(firstVaultName(null, "@-.", ["vault"])).toBe("Vault 2");
  });
});

describe("bootstrapOrganization's first vault", () => {
  it("is an ordinary vault named after its person", async () => {
    state.userName = "Dana Cohen";
    await bootstrapOrganization("user-1", "john@x.com");
    expect(state.vaultCreates).toHaveLength(1);
    expect(state.vaultCreates[0]?.data).toMatchObject({
      name: "Dana's vault",
      slug: "dana-s-vault",
      createdByUserId: "user-1",
    });
  });

  it("writes the organization, then its vault, both in one transaction", async () => {
    const result = await bootstrapOrganization("user-1", "john@x.com");
    expect(state.writes).toEqual(["organization:true", "vault:true"]);
    // The vault names the organization that was just made.
    const organizationId = state.orgCreates[0]?.data.id;
    expect(organizationId).toBeTruthy();
    expect(state.vaultCreates[0]?.data.organizationId).toBe(organizationId);
    expect(result).toEqual({
      workspace: { id: "ws-1", organizationId },
      organization: { id: organizationId },
    });
  });

  it("never names the vault after the org's display name", async () => {
    await bootstrapOrganization("user-1", "john@x.com", "Acme Inc");
    // The org takes the typed display name; the vault is named after its person.
    expect(state.orgCreates[0]?.data.name).toBe("Acme Inc");
    expect(state.vaultCreates[0]?.data.name).toBe("john's vault");
  });

  it("takes a number and a random tail when a vault holds the name and the slug", async () => {
    state.vaults = [{ name: "John's Vault", slug: "john-s-vault-2" }];
    await bootstrapOrganization("user-1", "john@x.com");
    expect(state.vaultCreates[0]?.data.name).toBe("john's vault 2");
    expect(state.vaultCreates[0]?.data.slug).toMatch(
      /^john-s-vault-2-[a-z0-9]{1,6}$/,
    );
  });
});

describe("bootstrapOrganization org naming", () => {
  it("names the org after the email's company, never the person", async () => {
    await bootstrapOrganization("user-1", "john@eu.acme.co.uk");
    expect(state.orgCreates[0]?.data).toMatchObject({
      name: "acme",
      slug: "acme-user-1",
    });
  });

  it("names a shared mailbox's org after the address's local part", async () => {
    await bootstrapOrganization("user-1", "john.smith@gmail.com");
    expect(state.orgCreates[0]?.data.name).toBe("john.smith");
  });
});
