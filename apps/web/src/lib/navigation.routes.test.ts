import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import type { ScreenPage, WorkspacePage } from "./navigation";

/**
 * Two guards that keep `lib/navigation.ts` the only place a dashboard URL is
 * spelled out, so a page can move by editing a
 * builder rather than hunting template literals:
 *
 * 1. No source file builds a `/w/<id>`, `/org/<id>` or `/o/<id>` URL by hand. The
 *    builders exist for that; a new literal is a link the next move strands.
 * 2. The builders' page unions match the route tree, both ways: a page in
 *    the union that no longer exists is a dead link the type system would
 *    otherwise keep accepting, and a page in the tree the union lacks is a
 *    page the next move cannot see.
 */

const SRC = join(import.meta.dirname, "..");
const APP = join(SRC, "app", "(dashboard)");

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
};

describe("hand-built dashboard URLs", () => {
  it("live only in lib/navigation.ts", () => {
    const offenders = walk(SRC)
      .filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f))
      .filter((f) => relative(SRC, f) !== join("lib", "navigation.ts"))
      .flatMap((f) => {
        const lines = readFileSync(f, "utf8").split("\n");
        return lines.flatMap((line, i) =>
          /[`"']\/(w|org|o)\/\$\{/.test(line)
            ? [`${relative(SRC, f)}:${i + 1}: ${line.trim()}`]
            : [],
        );
      });
    expect(offenders).toEqual([]);
  });
});

/** Route-group dirs `(admin)` and `(tabs)` do not appear in the URL. */
const urlOf = (dir: string, root: string): string =>
  relative(root, dir)
    .split(sep)
    .filter((s) => !/^\(.*\)$/.test(s))
    .join("/");

/** Every page directly under `root` whose URL has no dynamic segment:
 *  the pages a closed union can name. */
const staticPages = (root: string): string[] =>
  walk(root)
    .filter((f) => f.endsWith(`${sep}page.tsx`))
    .map((f) => urlOf(join(f, ".."), root))
    .filter((u) => !u.includes("["))
    .sort();

// A union's members, spelled out ONCE here and checked against the tree.
// `satisfies` keeps this list from drifting from the type; the test keeps
// the type from drifting from the tree.
const SCREEN_PAGES = [
  "",
  "vaults",
  "agents",
  "usage",
  "activity",
  "settings",
  "settings/general",
  "settings/api-keys",
  "settings/apps",
  "settings/rules",
  "settings/plan",
  "settings/members",
  "settings/groups",
  "settings/shared-items",
  "settings/sign-in",
] as const satisfies readonly ScreenPage[];

// Linked before they land. Empty: every page the redirects send to exists.
const SCREEN_PAGES_PENDING = new Set<string>([]);

const WORKSPACE_PAGES = [
  "",
  "agents",
  "activity",
  "connections",
  "settings",
  "settings/general",
  "settings/install",
  "settings/api-key",
] as const satisfies readonly WorkspacePage[];

describe("route builder unions", () => {
  // Every old organization address redirects now (`screens-redirects.js`):
  // the old org tree is gone (`old-settings-gone.test.ts` pins its files).
  it("no page is left under /org/[orgId]", () => {
    expect(existsSync(join(APP, "org", "[orgId]"))).toBe(false);
  });

  it("ScreenPage names exactly the static pages under /o/[orgId]", () => {
    expect([...SCREEN_PAGES].sort()).toEqual(
      staticPages(join(APP, "o", "[orgId]")).filter(
        (u) => !SCREEN_PAGES_PENDING.has(u),
      ),
    );
  });

  it("a pending screen page is not in the tree yet", () => {
    const tree = new Set(staticPages(join(APP, "o", "[orgId]")));
    expect([...SCREEN_PAGES_PENDING].filter((u) => tree.has(u))).toEqual([]);
  });

  // Every old workspace address is one page now: the root and a catch-all
  // below it, which send the browser on to the vault. So every name in
  // WorkspacePage lands, and no static page is left to list.
  it("WorkspacePage lands on the old workspace page, at the root and below", () => {
    const ws = join(APP, "w", "[workspaceId]");
    expect(staticPages(ws)).toEqual([""]);
    expect(
      walk(ws).some((f) => f.endsWith(join("[...rest]", "page.tsx"))),
    ).toBe(true);
    expect(WORKSPACE_PAGES.length).toBeGreaterThan(0);
  });
});
