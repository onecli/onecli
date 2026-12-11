// @vitest-environment jsdom
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import AccountLoading from "./account/loading";
import OrgLoading from "./o/[orgId]/loading";
import SettingsTabLoading from "./o/[orgId]/settings/(tabs)/loading";
import UsageActivityLoading from "./o/[orgId]/usage/activity/loading";
import MachineLoading from "./o/[orgId]/v/[vaultId]/access/machines/[machineId]/loading";
import VaultAccessLoading from "./o/[orgId]/v/[vaultId]/access/loading";
import VaultLoading from "./o/[orgId]/v/[vaultId]/loading";
import VaultServicesLoading from "./o/[orgId]/v/[vaultId]/services/loading";
import VaultSessionsLoading from "./o/[orgId]/v/[vaultId]/sessions/loading";

/**
 * Every dashboard page has its own `loading.tsx`, beside its `page.tsx`.
 *
 * A click on a link shows the nearest loading boundary above the page
 * until the page's server render arrives. Next prefetches a dynamic page
 * down to its own boundary, so with one beside every page the click lands
 * at once on that page's own picture: its title, its tabs, the shape of its
 * list, and nothing jumps when the content fills in. With only a shared
 * boundary higher up, every page would open on the same generic picture.
 *
 * The pages left out never draw anything of their own: each only forwards
 * to its new address, or is the design gallery.
 */

const here = import.meta.dirname;

const NO_BOUNDARY = new Set([
  // The design gallery: a page for the team, off every nav.
  "design",
  // Old addresses: each forwards to its page and draws nothing.
  "account/audit-logs",
  "org",
  "o/[orgId]/settings",
  "o/[orgId]/v/[vaultId]/activity",
  "o/[orgId]/v/[vaultId]/sessions/[sessionId]",
  // The short link to a vault: it finds the organization and forwards.
  "v/[vaultId]",
]);

const pageFolders = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) pageFolders(full, out);
    else if (entry === "page.tsx") out.push(dir);
  }
  return out;
};

const route = (folder: string) => relative(here, folder).split(sep).join("/");

afterEach(cleanup);

describe("the dashboard's loading boundaries", () => {
  const folders = pageFolders(here);

  it.each(folders.filter((folder) => !NO_BOUNDARY.has(route(folder))))(
    "%s has its own loading.tsx",
    (folder) => {
      expect(existsSync(join(folder, "loading.tsx")), route(folder)).toBe(true);
    },
  );

  // The organization's own boundary shows for any page under it whose
  // skeleton has not arrived yet: it must never be one page's picture.
  it("the organization-wide fallback names no page", () => {
    render(<OrgLoading />);
    expect(screen.getByText("Loading page")).toBeInTheDocument();
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("leaves out only pages that are still there", () => {
    const routes = new Set(folders.map(route));
    for (const exempt of NO_BOUNDARY) expect(routes, exempt).toContain(exempt);
  });

  // Next nests a folder's `loading.tsx` inside that same folder's
  // `layout.tsx`, so the Settings title and tab bar (the `(tabs)` layout)
  // stay on screen while a tab's body loads.
  it("keeps the Settings chrome outside a tab's skeleton", () => {
    const tabs = join(here, "o/[orgId]/settings/(tabs)");
    expect(existsSync(join(tabs, "layout.tsx"))).toBe(true);
    expect(existsSync(join(tabs, "loading.tsx"))).toBe(true);
  });

  it("each skeleton says what is loading", () => {
    for (const [Loading, words] of [
      [SettingsTabLoading, "Loading settings"],
      [AccountLoading, "Loading your account"],
      [VaultLoading, "Loading vault"],
      [VaultServicesLoading, "Loading services"],
      [VaultSessionsLoading, "Loading agent sessions"],
      [UsageActivityLoading, "Loading activity"],
      [VaultAccessLoading, "Loading access"],
      [MachineLoading, "Loading machine"],
    ] as const) {
      render(<Loading />);
      expect(screen.getByText(words)).toBeInTheDocument();
      cleanup();
    }
  });

  it("draws what never changes for real: a page's title, the Overview's four numbers", () => {
    for (const [Loading, title] of [
      [VaultServicesLoading, "Services"],
      [VaultSessionsLoading, "Agent sessions"],
      [UsageActivityLoading, "Usage"],
      [VaultAccessLoading, "Access"],
    ] as const) {
      render(<Loading />);
      expect(
        screen.getByRole("heading", { level: 1, name: title }),
      ).toBeInTheDocument();
      cleanup();
    }
    render(<VaultLoading />);
    for (const label of ["Services", "Active sessions", "Requests today (UTC)"])
      expect(screen.getByText(label)).toBeInTheDocument();
  });

  // `/o/<orgId>` only forwards to a vault: its boundary is the
  // organization's own, which names no page.
  it("the organization's home has no picture of its own", () => {
    expect(existsSync(join(here, "o/[orgId]/page.tsx"))).toBe(true);
    expect(existsSync(join(here, "o/[orgId]/loading.tsx"))).toBe(true);
  });
});
