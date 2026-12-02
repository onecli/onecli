import { describe, expect, it } from "vitest";
import {
  activeScreensNavId,
  SCREENS_NAV_IDS,
  screensNavRows,
} from "./screens-nav";

describe("screensNavRows", () => {
  it("lists Overview, Vaults, Agents and Usage for the organization, in order", () => {
    expect(
      screensNavRows("o1").map(({ id, title, href }) => [id, title, href]),
    ).toEqual([
      ["overview", "Overview", "/o/o1"],
      ["vaults", "Vaults", "/o/o1/vaults"],
      ["agents", "Agents", "/o/o1/agents"],
      ["usage", "Usage", "/o/o1/usage"],
    ]);
  });

  it("has no row for agent profiles, which the mock still draws", () => {
    const titles = screensNavRows("o1").map((row) => row.title);
    expect(titles.some((title) => /profile/i.test(title))).toBe(false);
  });

  it("names the same rows, in order, for the shell's loading picture", () => {
    expect(SCREENS_NAV_IDS).toEqual(screensNavRows("o1").map((row) => row.id));
  });

  it("encodes the organization id", () => {
    expect(screensNavRows("a/b")[1]?.href).toBe("/o/a%2Fb/vaults");
  });
});

describe("activeScreensNavId", () => {
  it.each([
    ["/o/o1", "overview"],
    ["/o/o1/", "overview"],
    ["/o/o1/vaults", "vaults"],
    ["/o/o1/v/v1", "vaults"],
    ["/o/o1/i/i1", "vaults"],
    ["/o/o1/agents", "agents"],
    ["/o/o1/a/a1", "agents"],
    ["/o/o1/usage", "usage"],
    ["/o/o1/activity", "usage"],
  ])("%s is under %s", (pathname, id) => {
    expect(activeScreensNavId(pathname)).toBe(id);
  });

  it("is no row on settings, a look-alike, or off the 3.0 screens", () => {
    for (const pathname of [
      "/o/o1/settings",
      "/o/o1/vaultsy",
      "/o/o1/agentsy",
      "/o/o1/ab",
      "/o/o1/version",
      "/o/o1/items",
      "/org/o1/usage",
      "/w/v1",
      "/",
    ]) {
      expect(activeScreensNavId(pathname)).toBeNull();
    }
  });
});
