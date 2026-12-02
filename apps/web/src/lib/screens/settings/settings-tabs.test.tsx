// @vitest-environment jsdom
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const nav = vi.hoisted(() => ({
  pathname: "/o/o1/settings/general",
}));
vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
}));

import { SETTINGS_PAGES } from "./settings-pages";
import { SettingsTabs, settingsTabFrom } from "./settings-tabs";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TABS = join(
  SRC,
  "app",
  "(dashboard)",
  "o",
  "[orgId]",
  "settings",
  "(tabs)",
);

afterEach(() => {
  cleanup();
  nav.pathname = "/o/o1/settings/general";
});

describe("the settings pages", () => {
  // The bar must never link to a page that is not there.
  it("each has a page file on its route, under the tabs layout", () => {
    expect(SETTINGS_PAGES.length).toBeGreaterThan(0);
    for (const entry of SETTINGS_PAGES)
      expect(
        existsSync(
          join(
            TABS,
            ...entry.page.replace(/^settings\//, "").split("/"),
            "page.tsx",
          ),
        ),
        entry.page,
      ).toBe(true);
    expect(existsSync(join(TABS, "layout.tsx"))).toBe(true);
  });

  // Team is the sidebar's own row, not a tab.
  it("are General, Groups, Shared items, App config, Rules, API keys, Sign-in, with no counts", () => {
    expect(SETTINGS_PAGES.map((entry) => entry.title)).toEqual([
      "General",
      "Groups",
      "Shared items",
      "App config",
      "Rules",
      "API keys",
      "Sign-in",
    ]);
  });
});

describe("which tab the pathname selects", () => {
  it("is the page the path is on, and stays on Apps under an app", () => {
    expect(settingsTabFrom("o1", "/o/o1/settings/groups")).toBe(
      "settings/groups",
    );
    expect(settingsTabFrom("o1", "/o/o1/settings/apps/github")).toBe(
      "settings/apps",
    );
    expect(settingsTabFrom("o1", "/o/o1/settings/shared-items/s1")).toBe(
      "settings/shared-items",
    );
  });

  it("is none on the index, on Plan, or in another organization", () => {
    expect(settingsTabFrom("o1", "/o/o1/settings")).toBeNull();
    expect(settingsTabFrom("o1", "/o/o1/settings/plan")).toBeNull();
    expect(settingsTabFrom("o1", "/o/o2/settings/general")).toBeNull();
  });
});

describe("the settings bar", () => {
  it("links each page, the current one marked as the page", () => {
    nav.pathname = "/o/o1/settings/groups";
    render(<SettingsTabs orgId="o1" />);
    const bar = screen.getByRole("navigation", { name: "Settings pages" });
    const links = within(bar).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual(
      SETTINGS_PAGES.map((entry) => entry.title),
    );
    // Links, not tabs: a tab would need a panel to point at.
    expect(screen.queryByRole("tab")).toBeNull();
    expect(within(bar).getByRole("link", { name: "Groups" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      within(bar).getByRole("link", { name: "General" }),
    ).not.toHaveAttribute("aria-current");
  });

  it("goes to each page's own address", () => {
    render(<SettingsTabs orgId="o1" />);
    expect(screen.getByRole("link", { name: "Rules" })).toHaveAttribute(
      "href",
      "/o/o1/settings/rules",
    );
  });
});
