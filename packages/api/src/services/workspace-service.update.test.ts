import { beforeEach, describe, expect, it, vi } from "vitest";

// updateOrgWorkspace: a rename re-derives the slug, a taken slug gets a random
// tail instead of a refusal, and the lookup is fenced to the organization
// that owns the workspace. A personal vault is never renamed.

const state = vi.hoisted(() => ({
  updateArgs: null as { data?: Record<string, unknown> } | null,
  /** The slug the renamed workspace holds before the rename. */
  ownSlug: "ws-one" as string | null,
  /** Slugs other workspaces of org-1 hold. */
  taken: [] as string[],
  /** The person whose personal vault ws-1 is, or null. */
  personalUserId: null as string | null,
}));

vi.mock("@onecli/db", () => ({
  Prisma: { PrismaClientKnownRequestError: class extends Error {} },
  db: {
    workspace: {
      // The slug probe carries NOT and a slug; the workspace lookup is
      // honoured only for the org that owns it.
      findFirst: async ({
        where,
      }: {
        where: {
          id?: string;
          organizationId?: string;
          slug?: string;
          NOT?: unknown;
        };
      }) => {
        if (where.organizationId !== "org-1") return null;
        if (where.NOT) {
          return state.taken.includes(where.slug ?? "") ? { id: "ws-2" } : null;
        }
        return {
          id: "ws-1",
          slug: state.ownSlug,
          personalUserId: state.personalUserId,
        };
      },
      update: async (args: { data?: Record<string, unknown> }) => {
        state.updateArgs = args;
        return { id: "ws-1", ...args.data };
      },
    },
  },
}));

import { updateOrgWorkspace } from "./workspace-service";

beforeEach(() => {
  state.updateArgs = null;
  state.ownSlug = "ws-one";
  state.taken = [];
  state.personalUserId = null;
});

describe("updateOrgWorkspace", () => {
  it("refuses to rename a personal vault, and writes nothing", async () => {
    state.personalUserId = "user-1";
    await expect(
      updateOrgWorkspace("org-1", "ws-1", { name: "Renamed" }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "A personal vault cannot be renamed or deleted.",
    });
    expect(state.updateArgs).toBeNull();
  });

  it("renames and re-derives the slug", async () => {
    await updateOrgWorkspace("org-1", "ws-1", { name: "  Renamed  " });
    expect(state.updateArgs?.data).toEqual({
      name: "Renamed",
      slug: "renamed",
    });
  });

  it("accepts a name another workspace holds, with a tail on the slug", async () => {
    state.taken = ["renamed"];
    await updateOrgWorkspace("org-1", "ws-1", { name: "Renamed" });
    expect(state.updateArgs?.data?.name).toBe("Renamed");
    expect(state.updateArgs?.data?.slug).toMatch(/^renamed-[a-z0-9]{6}$/);
  });

  it("keeps the slug when only the case or a symbol of the name changes", async () => {
    state.ownSlug = "renamed-ab12cd";
    state.taken = ["renamed"];
    await updateOrgWorkspace("org-1", "ws-1", { name: "RENAMED!" });
    expect(state.updateArgs?.data).toEqual({
      name: "RENAMED!",
      slug: "renamed-ab12cd",
    });
  });

  it("fences the lookup by organization", async () => {
    await expect(
      updateOrgWorkspace("org-other", "ws-1", { name: "X" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(state.updateArgs).toBeNull();
  });
});
