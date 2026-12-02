import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Owner-derived workspace naming. `workspaceNameForOwner` is the naming law
 * for a vault named after a person; what is pinned here is that its output
 * is ALWAYS a valid workspace name (the create path throws on invalid
 * names, so a bad derivation would turn an auto-create flow into a hard
 * failure). And `bootstrapOrganization` gives the owner their personal
 * vault, never a vault named after the org's display name.
 */

interface OrgCreateArgs {
  data: { id: string; name: string; slug: string };
}

interface VaultCreateArgs {
  data: {
    name: string;
    slug: string;
    organizationId: string;
    personalUserId?: string;
  };
}

const state = vi.hoisted(() => ({
  orgCreates: [] as OrgCreateArgs[],
  vaultCreates: [] as VaultCreateArgs[],
  /** Each write in order, and whether it ran inside the transaction. */
  writes: [] as string[],
  inTransaction: false,
  /** Whether the organization already holds the personal vault's slug. */
  slugTaken: false,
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
    workspace: {
      // The slug probe of the personal vault.
      findUnique: async () => (state.slugTaken ? { id: "other" } : null),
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

import {
  bootstrapOrganization,
  workspaceNameForOwner,
} from "./organization-service";

beforeEach(() => {
  state.orgCreates.length = 0;
  state.vaultCreates.length = 0;
  state.writes.length = 0;
  state.slugTaken = false;
});

describe("workspaceNameForOwner", () => {
  it("uses the owner's display name, trimmed", () => {
    expect(workspaceNameForOwner("  John Smith  ", "j@x.com")).toBe(
      "John Smith",
    );
  });

  it("falls back to the email when the name is null or undefined", () => {
    expect(workspaceNameForOwner(null, "owner@example.com")).toBe(
      "owner@example.com",
    );
    expect(workspaceNameForOwner(undefined, "owner@example.com")).toBe(
      "owner@example.com",
    );
  });

  it("rejects a whitespace-only name (validateDisplayName treats empty as valid)", () => {
    expect(workspaceNameForOwner("   ", "owner@example.com")).toBe(
      "owner@example.com",
    );
  });

  it("rejects a name below the 2-char minimum", () => {
    expect(workspaceNameForOwner("J", "owner@example.com")).toBe(
      "owner@example.com",
    );
  });

  it("rejects a name above the 50-char maximum", () => {
    expect(workspaceNameForOwner("x".repeat(51), "owner@example.com")).toBe(
      "owner@example.com",
    );
  });

  it("rejects a name without an ASCII letter or digit (platform rule)", () => {
    expect(workspaceNameForOwner("田中太郎", "tanaka@example.jp")).toBe(
      "tanaka@example.jp",
    );
  });

  it("converges when the name IS the email (the hosted sign-in's claim fallback)", () => {
    expect(
      workspaceNameForOwner("owner@example.com", "owner@example.com"),
    ).toBe("owner@example.com");
  });

  it("clamps an over-long email to the 50-char maximum", () => {
    const longEmail = `${"a".repeat(60)}@example.com`;
    expect(workspaceNameForOwner(null, longEmail)).toBe("a".repeat(50));
  });

  it("survives a pathological email with the final guard", () => {
    expect(workspaceNameForOwner(null, "   ")).toBe("Personal");
    expect(workspaceNameForOwner(null, "@-.")).toBe("Personal");
  });

  it("never splits a surrogate pair at the clamp boundary", () => {
    // 49 ASCII chars put the emoji (2 UTF-16 units) astride index 50; the
    // clamp must drop the orphaned high half, not emit an ill-formed string.
    const email = `${"a".repeat(49)}\u{1F600}@example.com`;
    expect(workspaceNameForOwner(null, email)).toBe("a".repeat(49));
  });
});

describe("bootstrapOrganization's first vault", () => {
  it("is the owner's personal vault, theirs alone", async () => {
    await bootstrapOrganization("user-1", "john@x.com");
    expect(state.vaultCreates).toHaveLength(1);
    expect(state.vaultCreates[0]?.data).toMatchObject({
      name: "Personal",
      slug: "personal-user-1",
      personalUserId: "user-1",
    });
    // The person's own row with it: organization-service.pg.test.ts.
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
    // The org takes the typed display name; the vault is the owner's own.
    expect(state.orgCreates[0]?.data.name).toBe("Acme Inc");
    expect(state.vaultCreates[0]?.data.name).toBe("Personal");
  });

  it("takes a random tail when a vault someone named that way holds the slug", async () => {
    state.slugTaken = true;
    await bootstrapOrganization("user-1", "john@x.com");
    expect(state.vaultCreates[0]?.data.slug).toMatch(
      /^personal-user-1-[a-z0-9]{1,6}$/,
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
