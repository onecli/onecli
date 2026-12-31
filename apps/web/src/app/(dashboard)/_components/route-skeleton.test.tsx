// @vitest-environment jsdom
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A first load draws the page's own skeleton while sign-in and the session
 * check run, so the page lands where its picture stood. The list of
 * pictures by address must stay the `loading.tsx` files' own: every page
 * with one is in it, drawing the same picture, and nothing else is.
 */

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

const { routeSkeleton, ROUTE_SKELETON_PATTERNS } =
  await import("./route-skeleton");

const dashboard = join(import.meta.dirname, "..");

// The boundaries that are no one page's picture: the organization's, which
// names no page, and a Settings tab's body, which the Settings entries
// draw inside the Settings title and tabs.
const NOT_A_PAGE = new Set(["o/[orgId]", "o/[orgId]/settings/(tabs)"]);

const loadingFolders = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) loadingFolders(full, out);
    else if (entry === "loading.tsx") out.push(dir);
  }
  return out;
};

const folderRoute = (folder: string) =>
  relative(dashboard, folder).split(sep).join("/");

// The address of a folder: route groups such as `(tabs)` are not in it.
const patternOf = (route: string) =>
  `/${route
    .split("/")
    .filter((part) => !part.startsWith("("))
    .join("/")}`;

const sampleOf = (pattern: string) => pattern.replace(/\[[^\]]+\]/g, "x1");

const pages = loadingFolders(dashboard)
  .map(folderRoute)
  .filter((route) => !NOT_A_PAGE.has(route));

const htmlOf = (node: React.ReactNode) => {
  const { container } = render(<>{node}</>);
  const html = container.innerHTML;
  cleanup();
  return html;
};

afterEach(cleanup);

describe("routeSkeleton", () => {
  it.each(pages)("%s draws its loading.tsx picture", async (route) => {
    const pattern = patternOf(route);
    expect(ROUTE_SKELETON_PATTERNS, route).toContain(pattern);
    const { default: Loading } = await import(
      join(dashboard, route, "loading.tsx")
    );
    const own = htmlOf(<Loading />);
    expect(own, route).not.toBe("");
    expect(htmlOf(routeSkeleton(sampleOf(pattern))), route).toContain(own);
  });

  it("lists no address that has no loading.tsx of its own", () => {
    const patterns = new Set(pages.map(patternOf));
    for (const pattern of ROUTE_SKELETON_PATTERNS)
      expect(patterns, pattern).toContain(pattern);
  });

  it("draws a Settings tab inside the Settings title and tabs, the open one marked", () => {
    render(<>{routeSkeleton("/o/o1/settings/api-keys")}</>);
    expect(
      screen.getByRole("heading", { level: 1, name: "Settings" }),
    ).toBeInTheDocument();
    expect(screen.getByText("API keys")).toHaveClass("text-foreground");
    expect(screen.getByText("General")).not.toHaveClass("text-foreground");
  });

  it("draws the tabs the Settings bar draws before /v2/me names the viewer", () => {
    // A member's tabs: the bar shows an admin's only once the role is read.
    render(<>{routeSkeleton("/o/o1/settings/rules")}</>);
    expect(screen.getByText("Loading the rules")).toBeInTheDocument();
    const bar = screen.getByText("General").parentElement;
    const tabs = Array.from(bar?.children ?? [], (tab) => tab.textContent);
    expect(tabs).toEqual(["General", "API keys"]);
    // Rules is an admin's tab, so none is marked, as in the bar.
    expect(bar?.querySelector(".text-foreground")).toBeNull();
  });

  it("has no picture for an address with no page of its own", () => {
    for (const path of ["/o/o1", "/design", "/o/o1/v/v1/unknown", "/"])
      expect(routeSkeleton(path), path).toBeUndefined();
  });

  it("is checked against folders that are still there", () => {
    for (const route of NOT_A_PAGE)
      expect(existsSync(join(dashboard, route, "loading.tsx")), route).toBe(
        true,
      );
  });
});
