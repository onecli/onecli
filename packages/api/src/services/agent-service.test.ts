import { beforeEach, describe, expect, it, vi } from "vitest";

// In-memory `@onecli/db` mock covering what `updateAgent` touches.

interface AgentRow {
  id: string;
  workspaceId: string;
  identifier: string;
  name: string;
}

const store = vi.hoisted(() => ({
  agents: [] as AgentRow[],
  updated: [] as { where: unknown; data: Record<string, unknown> }[],
}));

vi.mock("@onecli/db", () => ({
  db: {
    agent: {
      findFirst: async ({
        where,
      }: {
        where: { workspaceId: string; id: string };
      }) =>
        store.agents.find(
          (a) => a.workspaceId === where.workspaceId && a.id === where.id,
        ) ?? null,
      update: async (args: {
        where: unknown;
        data: Record<string, unknown>;
      }) => {
        store.updated.push(args);
        return {};
      },
    },
  },
}));

const { updateAgent } = await import("./agent-service");

const seedAgent = (identifier: string) => {
  store.agents.push({
    id: `id-${identifier}`,
    workspaceId: "p1",
    identifier,
    name: identifier,
  });
};

beforeEach(() => {
  store.agents = [];
  store.updated = [];
});

describe("updateAgent", () => {
  it("renames, trimming the name", async () => {
    seedAgent("byo-1");
    await updateAgent("p1", "id-byo-1", { name: "  New Name  " });
    expect(store.updated.at(-1)!.data).toEqual({ name: "New Name" });
  });

  it("never moves the identifier on a rename", async () => {
    seedAgent("pinned");
    await updateAgent("p1", "id-pinned", { name: "Renamed" });
    expect(store.updated.at(-1)!.data).toEqual({ name: "Renamed" });
  });

  it("rejects a blank name", async () => {
    seedAgent("byo-3");
    await expect(
      updateAgent("p1", "id-byo-3", { name: "  " }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(store.updated).toEqual([]);
  });

  it("404s on an unknown agent", async () => {
    await expect(
      updateAgent("p1", "missing", { name: "X" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
