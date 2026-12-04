import { describe, expect, it } from "vitest";
import type { Vault } from "@/lib/api/v2-vaults";
import { SIDEBAR_VAULTS_LIMIT, sidebarVaults } from "./sidebar-vaults";

const vault = (id: string, personal = false): Vault => ({
  id,
  name: id,
  slug: null,
  personal,
  agentCount: 0,
  itemCount: 0,
  lastUsedAt: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  members: [],
  memberCount: 0,
  logoUrl: null,
});

/** `n` shared vaults, v1 to vn, oldest first as the API lists them. */
const shared = (n: number): Vault[] =>
  Array.from({ length: n }, (_, i) => vault(`v${i + 1}`));

const ids = (vaults: readonly Vault[]) => vaults.map((v) => v.id);

describe("sidebarVaults", () => {
  it("shows eight vaults", () => {
    expect(SIDEBAR_VAULTS_LIMIT).toBe(8);
  });

  it("lists every vault, and no All vaults, when they fit", () => {
    const page = shared(SIDEBAR_VAULTS_LIMIT);
    expect(sidebarVaults({ page, morePages: false })).toEqual({
      rows: page,
      more: false,
    });
  });

  it("shows the first ones in the list's order, then All vaults", () => {
    const { rows, more } = sidebarVaults({
      page: shared(15),
      morePages: false,
    });
    expect(ids(rows)).toEqual(["v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8"]);
    expect(more).toBe(true);
  });

  it("leads to All vaults when the list has more pages", () => {
    expect(sidebarVaults({ page: shared(3), morePages: true }).more).toBe(true);
  });

  it("puts the personal vault first, wherever the list has it", () => {
    const page = [...shared(12), vault("mine", true)];
    const { rows } = sidebarVaults({ page, morePages: false });
    expect(ids(rows)).toEqual([
      "mine",
      "v1",
      "v2",
      "v3",
      "v4",
      "v5",
      "v6",
      "v7",
    ]);
  });

  it("puts the personal vault read on its own first, once", () => {
    const own = vault("mine", true);
    const { rows, more } = sidebarVaults({
      page: shared(50),
      morePages: true,
      personal: own,
    });
    expect(ids(rows)).toEqual([
      "mine",
      "v1",
      "v2",
      "v3",
      "v4",
      "v5",
      "v6",
      "v7",
    ]);
    expect(more).toBe(true);
    // The page's own row wins over the separate read: never listed twice.
    expect(
      ids(
        sidebarVaults({
          page: [vault("mine", true), ...shared(2)],
          morePages: false,
          personal: own,
        }).rows,
      ),
    ).toEqual(["mine", "v1", "v2"]);
  });

  it("keeps the open vault in view past the limit, after the others", () => {
    const page = shared(15);
    const { rows, more } = sidebarVaults({
      page,
      morePages: false,
      current: page[11],
    });
    expect(ids(rows)).toEqual([
      ...["v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8"],
      "v12",
    ]);
    expect(more).toBe(true);
  });

  it("does not repeat the open vault when it is already listed", () => {
    const page = shared(15);
    const { rows } = sidebarVaults({
      page,
      morePages: false,
      current: page[2],
    });
    expect(ids(rows)).toEqual(["v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8"]);
  });

  it("keeps an open vault the first page does not hold", () => {
    const { rows } = sidebarVaults({
      page: shared(50),
      morePages: true,
      current: vault("v77"),
    });
    expect(rows.at(-1)?.id).toBe("v77");
    expect(rows).toHaveLength(SIDEBAR_VAULTS_LIMIT + 1);
  });

  it("drops All vaults when the open vault was the only one left out", () => {
    const page = shared(SIDEBAR_VAULTS_LIMIT + 1);
    const { rows, more } = sidebarVaults({
      page,
      morePages: false,
      current: page[SIDEBAR_VAULTS_LIMIT],
    });
    expect(rows).toHaveLength(SIDEBAR_VAULTS_LIMIT + 1);
    expect(more).toBe(false);
  });

  it("draws nothing for no vaults", () => {
    expect(sidebarVaults({ page: [], morePages: false })).toEqual({
      rows: [],
      more: false,
    });
  });
});
