import { describe, expect, it, vi } from "vitest";

// createWorkspace seeds the creator's owner binding atomically with the
// workspace: access checks are bindings-only, so the creator needs it.

const state = vi.hoisted(() => ({
  createArgs: null as { data?: Record<string, unknown> } | null,
}));

vi.mock("@onecli/db", () => {
  const client = {
    workspace: {
      // The organization's vaults, read for the new one's colour: two
      // there already, so the third colour is next.
      findMany: async () => [{ color: "navy" }, { color: "steel" }],
      create: async (args: { data?: Record<string, unknown> }) => {
        state.createArgs = args;
        return { id: "p1", name: "My Workspace", slug: "my-workspace-abc123" };
      },
    },
  };
  return {
    Prisma: {},
    db: {
      ...client,
      // The create and the "vault was made" step run in one transaction.
      $transaction: async (work: (tx: typeof client) => Promise<unknown>) =>
        work(client),
    },
  };
});

import { createWorkspace } from "./workspace-service";
import { firstVaultName } from "./organization-service";

describe("createWorkspace", () => {
  it("seeds the creator's owner binding with the workspace", async () => {
    await createWorkspace("u1", "u1@acme.com", "My Workspace", "org-1");
    const data = state.createArgs?.data ?? {};
    expect(data.createdByUserId).toBe("u1");
    // The colour its organization's vaults use least.
    expect(data.color).toBe("plum");
    expect(data.accessBindings).toEqual({
      create: { userId: "u1", role: "owner" },
    });
  });

  it("accepts every firstVaultName output shape", async () => {
    // Pins that the name sign-up gives a first vault passes this file's
    // private validateWorkspaceName, so the person can save it unchanged.
    // Covers the name branch, the clamped-email branch, a numbered name and
    // the terminal guard.
    const derived = [
      firstVaultName("John Smith", "j@x.com", []),
      firstVaultName(null, `${"a".repeat(60)}@example.com`, []),
      firstVaultName("\u{1F600}".repeat(60), "j@x.com", ["x"]),
      firstVaultName("Dana", "d@x.com", ["dana's VAULT", "Dana's vault 2"]),
      firstVaultName(null, "@-.", []),
    ];
    for (const name of derived) {
      await expect(
        createWorkspace("u1", "u1@acme.com", name, "org-1"),
      ).resolves.toBeTruthy();
    }
  });
});
