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
// Which pages a plan feature decides, as a build with plans would say, and
// the lock as the organization layout's gate would answer it. Made-up names:
// this also runs in the open-source build, which has no plans of its own.
vi.mock("@private/plans", () => ({
  settingsPageFeatures: {
    "settings/groups": ["feature-g"],
    "settings/sign-in": ["feature-a", "feature-b"],
  },
}));
const gate = vi.hoisted(() => ({ locked: [] as string[] }));
vi.mock("@/lib/feature-gate", () => ({
  useFeatureGate: () => ({
    isLocked: (feature: string) => gate.locked.includes(feature),
    guard: () => false,
    words: { locked: "locked-word" },
  }),
}));
// The viewer's role in each organization, as `/v2/me` answers it.
const viewer = vi.hoisted(() => ({
  roles: { o1: "owner" } as Record<string, "owner" | "admin" | "member">,
  pending: false,
}));
vi.mock("@/hooks/use-me", () => ({
  useMe: () => ({
    data: viewer.pending
      ? undefined
      : {
          organizations: Object.entries(viewer.roles).map(([id, role]) => ({
            id,
            role,
          })),
        },
  }),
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
  gate.locked = [];
  viewer.roles = { o1: "owner" };
  viewer.pending = false;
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
  it("are General, Groups, Shared services, App config, Rules, MCP, API keys, Sign-in", () => {
    expect(SETTINGS_PAGES.map((entry) => entry.title)).toEqual([
      "General",
      "Groups",
      "Shared services",
      "App config",
      "Rules",
      "MCP",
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
    expect(settingsTabFrom("o1", "/o/o1/settings/shared-services/s1")).toBe(
      "settings/shared-services",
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

  it("locks the tab of a page whose feature is locked, and still links it", () => {
    gate.locked = ["feature-g"];
    render(<SettingsTabs orgId="o1" />);
    const groups = screen.getByRole("link", {
      name: "Groups, locked-word",
    });
    expect(groups).toHaveAttribute("href", "/o/o1/settings/groups");
    expect(screen.getByRole("link", { name: "Sign-in" })).toBeInTheDocument();
  });

  it("locks Sign-in only when both of its parts are locked", () => {
    gate.locked = ["feature-a"];
    render(<SettingsTabs orgId="o1" />);
    expect(screen.getByRole("link", { name: "Sign-in" })).toBeInTheDocument();
    cleanup();
    gate.locked = ["feature-a", "feature-b"];
    render(<SettingsTabs orgId="o1" />);
    expect(
      screen.getByRole("link", { name: "Sign-in, locked-word" }),
    ).toBeInTheDocument();
  });

  it("locks nothing while every feature is open", () => {
    render(<SettingsTabs orgId="o1" />);
    expect(screen.queryByText(/locked-word/)).toBeNull();
  });
});

describe("the settings bar, by role", () => {
  const titles = () =>
    within(screen.getByRole("navigation", { name: "Settings pages" }))
      .getAllByRole("link")
      .map((link) => link.textContent);

  it.each(["owner", "admin"] as const)("shows the %s every page", (role) => {
    viewer.roles = { o1: role };
    render(<SettingsTabs orgId="o1" />);
    expect(titles()).toEqual(SETTINGS_PAGES.map((entry) => entry.title));
  });

  // A member gets no tab that would answer "not found".
  it("shows a member only the pages a member can use", () => {
    viewer.roles = { o1: "member" };
    render(<SettingsTabs orgId="o1" />);
    expect(titles()).toEqual(["General", "API keys"]);
  });

  it("goes by the role in the organization on screen, not another", () => {
    viewer.roles = { o1: "member", o2: "owner" };
    render(<SettingsTabs orgId="o1" />);
    expect(titles()).toEqual(["General", "API keys"]);
  });

  it("shows no admin page before /v2/me answers", () => {
    viewer.pending = true;
    render(<SettingsTabs orgId="o1" />);
    expect(titles()).toEqual(["General", "API keys"]);
  });
});
