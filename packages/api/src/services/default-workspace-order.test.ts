import { beforeEach, describe, expect, it, vi } from "vitest";

// `findUserDefaultWorkspace` over rows that share a timestamp. The stand-in
// below sorts by exactly the keys the query asks for, and hands back rows
// with equal keys in the order they were stored, as a database may.
type Row = Record<string, unknown>;
type Order = Record<string, "asc" | "desc">;

const rows = vi.hoisted(() => ({
  memberships: [] as Row[],
  workspaces: [] as Row[],
}));

const sorted = (list: Row[], orderBy: Order | Order[]): Row[] => {
  const keys = (Array.isArray(orderBy) ? orderBy : [orderBy]).flatMap((o) =>
    Object.entries(o),
  );
  return [...list].sort((a, b) => {
    for (const [key, direction] of keys) {
      const left = String(a[key]);
      const right = String(b[key]);
      if (left === right) continue;
      return (left < right ? -1 : 1) * (direction === "asc" ? 1 : -1);
    }
    return 0;
  });
};

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    organizationMember: {
      findFirst: async ({ orderBy }: { orderBy: Order | Order[] }) =>
        sorted(rows.memberships, orderBy)[0] ?? null,
    },
    workspace: {
      findFirst: async ({
        where,
        orderBy,
      }: {
        where: { organizationId: string };
        orderBy: Order | Order[];
      }) =>
        sorted(
          rows.workspaces.filter(
            (w) => w.organizationId === where.organizationId,
          ),
          orderBy,
        )[0] ?? null,
    },
  },
}));

import { findUserDefaultWorkspace } from "./organization-service";

const SAME = "2026-11-01T10:00:00.000Z";

beforeEach(() => {
  rows.memberships = [];
  rows.workspaces = [];
});

describe("findUserDefaultWorkspace, rows made in the same instant", () => {
  it("picks the organization with the lower id, whichever was stored first", async () => {
    const a = { organizationId: "org-a", createdAt: SAME };
    const b = { organizationId: "org-b", createdAt: SAME };
    rows.workspaces = [
      { id: "ws-in-a", organizationId: "org-a", createdAt: SAME },
      { id: "ws-in-b", organizationId: "org-b", createdAt: SAME },
    ];
    for (const stored of [
      [a, b],
      [b, a],
    ]) {
      rows.memberships = stored;
      expect(await findUserDefaultWorkspace("u1")).toMatchObject({
        id: "ws-in-a",
        organizationId: "org-a",
      });
    }
  });

  it("picks the vault with the lower id, whichever was stored first", async () => {
    rows.memberships = [{ organizationId: "org-a", createdAt: SAME }];
    const one = { id: "ws-1", organizationId: "org-a", createdAt: SAME };
    const two = { id: "ws-2", organizationId: "org-a", createdAt: SAME };
    for (const stored of [
      [one, two],
      [two, one],
    ]) {
      rows.workspaces = stored;
      expect(await findUserDefaultWorkspace("u1")).toMatchObject({
        id: "ws-1",
      });
    }
  });

  it("an older row still wins over a lower id", async () => {
    rows.memberships = [{ organizationId: "org-a", createdAt: SAME }];
    rows.workspaces = [
      { id: "ws-1", organizationId: "org-a", createdAt: SAME },
      {
        id: "ws-9",
        organizationId: "org-a",
        createdAt: "2026-10-01T10:00:00.000Z",
      },
    ];
    expect(await findUserDefaultWorkspace("u1")).toMatchObject({ id: "ws-9" });
  });
});
