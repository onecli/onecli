import { describe, expect, it, vi } from "vitest";

// createWorkspace seeds the creator's owner binding atomically with the
// workspace: access checks are bindings-only, so the creator needs it.

const state = vi.hoisted(() => ({
  createArgs: null as { data?: Record<string, unknown> } | null,
}));

vi.mock("@onecli/db", () => {
  const client = {
    workspace: {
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
import { workspaceNameForOwner } from "./organization-service";

describe("createWorkspace", () => {
  it("seeds the creator's owner binding with the workspace", async () => {
    await createWorkspace("u1", "u1@acme.com", "My Workspace", "org-1");
    const data = state.createArgs?.data ?? {};
    expect(data.createdByUserId).toBe("u1");
    expect(data.accessBindings).toEqual({
      create: { userId: "u1", role: "owner" },
    });
  });

  it("accepts every workspaceNameForOwner output shape", async () => {
    // Pins the equivalence between the shared display-name rules the naming
    // helper validates against and this file's private validateWorkspaceName,
    // so a derived name passed to createWorkspace never throws. Covers the
    // name branch, the clamped-email branch, and the terminal "Personal" guard.
    const derived = [
      workspaceNameForOwner("John Smith", "j@x.com"),
      workspaceNameForOwner(null, `${"a".repeat(60)}@example.com`),
      workspaceNameForOwner(null, "@-."),
    ];
    for (const name of derived) {
      await expect(
        createWorkspace("u1", "u1@acme.com", name, "org-1"),
      ).resolves.toBeTruthy();
    }
  });
});
