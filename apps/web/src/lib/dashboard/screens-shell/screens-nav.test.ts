import { describe, expect, it } from "vitest";
import {
  activeScreensNavId,
  SCREENS_NAV_IDS,
  screensNavRows,
  usageNavRow,
} from "./screens-nav";

describe("screensNavRows", () => {
  it("lists the open vault's Overview, Agent sessions, Services, Secret managers and Access, in order: Activity is Usage's", () => {
    expect(
      screensNavRows("o1", "v1").map(({ id, title, href }) => [
        id,
        title,
        href,
      ]),
    ).toEqual([
      ["overview", "Overview", "/o/o1/v/v1"],
      ["sessions", "Agent sessions", "/o/o1/v/v1/sessions"],
      ["services", "Services", "/o/o1/v/v1/services"],
      ["secret-managers", "Secret managers", "/o/o1/v/v1/secret-managers"],
      ["access", "Access", "/o/o1/v/v1/access"],
    ]);
  });

  it("leads to the organization's home, which forwards to a vault, when none is known", () => {
    expect(screensNavRows("o1", null).map((row) => row.href)).toEqual([
      "/o/o1",
      "/o/o1",
      "/o/o1",
      "/o/o1",
      "/o/o1",
    ]);
  });

  it("has no row for vaults, agents or settings", () => {
    const titles = screensNavRows("o1", "v1").map((row) => row.title);
    expect(titles).not.toContain("Vaults");
    expect(titles).not.toContain("Agents");
    expect(titles).not.toContain("Settings");
  });

  it("names the same rows, in order, for the shell's loading picture", () => {
    expect(SCREENS_NAV_IDS).toEqual(
      screensNavRows("o1", "v1").map((row) => row.id),
    );
  });

  it("encodes the organization and vault ids", () => {
    expect(screensNavRows("a/b", "v/1")[1]?.href).toBe(
      "/o/a%2Fb/v/v%2F1/sessions",
    );
  });
});

describe("usageNavRow", () => {
  it("is the organization's Usage", () => {
    const { id, title, href } = usageNavRow("a/b");
    expect([id, title, href]).toEqual(["usage", "Usage", "/o/a%2Fb/usage"]);
  });
});

describe("activeScreensNavId", () => {
  it.each([
    ["/o/o1/v/v1", "overview"],
    ["/o/o1/v/v1/", "overview"],
    ["/o/o1/v/v1/services", "services"],
    ["/o/o1/v/v1/services/svc1", "services"],
    ["/o/o1/v/v1/sessions", "sessions"],
    ["/o/o1/v/v1/sessions/a1", "sessions"],
    ["/o/o1/v/v1/access", "access"],
    ["/o/o1/v/v1/access/machines/mch1", "access"],
    ["/o/o1/usage", "usage"],
    ["/o/o1/usage/activity", "usage"],
  ])("%s is under %s", (pathname, id) => {
    expect(activeScreensNavId(pathname)).toBe(id);
  });

  it("is no row on All vaults, settings, a look-alike, or off the screens", () => {
    for (const pathname of [
      "/o/o1",
      "/o/o1/vaults",
      "/o/o1/settings",
      "/o/o1/usagey",
      "/o/o1/v/v1/people",
      "/o/o1/services",
      "/org/o1/usage",
      "/v/v1",
      "/",
    ]) {
      expect(activeScreensNavId(pathname)).toBeNull();
    }
  });
});
