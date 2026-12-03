import { beforeEach, describe, expect, it, vi } from "vitest";

interface Row {
  id: string;
  organizationId: string;
  createdByUserId: string;
  createdAt: number;
  /** Whether the caller's sharing rows reach it. */
  shared: boolean;
}

const state = vi.hoisted(() => ({
  role: null as string | null,
  rows: [] as Row[],
  calls: [] as { where: unknown; orderBy: unknown }[],
}));

vi.mock("../providers/access-check", () => ({
  roleOf: async () => state.role,
  roleAtLeast: (role: string | null, min: string) =>
    role !== null && (role === "owner" || role === min),
  usableVaultsWhere: (
    userId: string,
    organizationId: string,
    role: string | null,
  ) =>
    role === "admin" || role === "owner"
      ? { organizationId }
      : { organizationId, OR: [{ access: { some: { userId } } }] },
}));

// Evaluates the two where shapes defaultWorkspaceIn builds: the org fence,
// the member's sharing arms (`OR`), and the own-workspace arm.
const matches = (where: unknown, row: Row): boolean => {
  if (!where || typeof where !== "object") return true;
  const w = where as Record<string, unknown>;
  if (Array.isArray(w.AND)) return w.AND.every((p) => matches(p, row));
  if (w.organizationId && w.organizationId !== row.organizationId) return false;
  if (w.createdByUserId && w.createdByUserId !== row.createdByUserId)
    return false;
  if (Array.isArray(w.OR) && !row.shared) return false;
  return true;
};

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    workspace: {
      findFirst: async (args: { where: unknown; orderBy: unknown }) => {
        state.calls.push(args);
        const hit = state.rows
          .filter((r) => matches(args.where, r))
          .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
          .at(0);
        return hit ? { id: hit.id, organizationId: hit.organizationId } : null;
      },
    },
  },
}));

const { defaultWorkspaceIn } = await import("./managing-key-service");

const row = (id: string, over: Partial<Row> = {}): Row => ({
  id,
  organizationId: "o1",
  createdByUserId: "u2",
  createdAt: 1,
  shared: false,
  ...over,
});

describe("defaultWorkspaceIn", () => {
  beforeEach(() => {
    state.role = "admin";
    state.rows = [];
    state.calls = [];
  });

  it("answers null without a query for a non-member", async () => {
    state.role = null;
    state.rows = [row("w1", { createdByUserId: "u1" })];
    expect(await defaultWorkspaceIn("u1", "o1")).toBeNull();
    expect(state.calls).toEqual([]);
  });

  it("prefers the caller's own workspace", async () => {
    state.rows = [
      row("w0"),
      row("w1", { createdByUserId: "u1", createdAt: 2 }),
    ];
    expect((await defaultWorkspaceIn("u1", "o1"))?.id).toBe("w1");
    expect(state.calls).toHaveLength(1);
  });

  it("falls back to the oldest workspace of the org", async () => {
    state.rows = [
      row("w2", { createdAt: 2 }),
      row("w0", { organizationId: "o2" }),
    ];
    expect((await defaultWorkspaceIn("u1", "o1"))?.id).toBe("w2");
  });

  it("breaks a createdAt tie by id", async () => {
    state.rows = [row("wb"), row("wa")];
    expect((await defaultWorkspaceIn("u1", "o1"))?.id).toBe("wa");
    expect(state.calls[1]?.orderBy).toEqual([
      { createdAt: "asc" },
      { id: "asc" },
    ]);
  });

  it("skips a workspace a plain member cannot see, even their own", async () => {
    state.role = "member";
    state.rows = [
      row("w0", { createdByUserId: "u1" }),
      row("w1", { createdAt: 2, shared: true }),
    ];
    expect((await defaultWorkspaceIn("u1", "o1"))?.id).toBe("w1");
  });

  it("answers null for a member who can see nothing", async () => {
    state.role = "member";
    state.rows = [row("w0")];
    expect(await defaultWorkspaceIn("u1", "o1")).toBeNull();
  });
});
