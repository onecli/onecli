import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The old Settings modal, its banner headers and the old dashboard shell are
 * gone: its last page has a 3.0 page of its own in Settings. This reads every
 * source file the web app has, tests included, and pins each leftover at zero,
 * so none comes back by a stale merge. Each matcher has a planted-fault control.
 */

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const SELF = fileURLToPath(import.meta.url);

const filesUnder = (dir: string): string[] => {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== "node_modules") out.push(...filesUnder(full));
    } else out.push(full);
  }
  return out;
};

const rel = (file: string) => relative(SRC, file).split(sep).join("/");

/** Each leftover, as a matcher over one file's text. */
const LEFTOVERS = {
  DashboardShell: /\bDashboardShell\b/,
  PageBanner: /\bPageBanner\b|page-banner/,
  "character=": /\bcharacter=/,
  "<Character>": /<Character\b|components\/character["']/,
  "an import of lib/settings-modal":
    /["']@\/lib\/settings-modal\/|["'][./]+(?:lib\/)?settings-modal\//,
} as const;

const hitsIn = (dir: string) => {
  const hits: { file: string; leftover: string }[] = [];
  for (const file of filesUnder(dir)) {
    if (file === SELF || !/\.(ts|tsx|js|mjs)$/.test(file)) continue;
    const text = readFileSync(file, "utf8");
    for (const [leftover, re] of Object.entries(LEFTOVERS)) {
      if (re.test(text)) hits.push({ file: rel(file), leftover });
    }
  }
  return hits;
};

const modalFiles = (src: string) =>
  filesUnder(join(src, "lib", "settings-modal"));

/**
 * Pages and layouts under the old `/org` tree. Every `/org/...` address is
 * a redirect rule now, so the only file left is the bare `/org` page, which
 * only redirects.
 */
const ORG_KEPT = new Set(["page.tsx"]);
const oldOrgFiles = (src: string) => {
  const root = join(src, "app", "(dashboard)", "org");
  return filesUnder(root)
    .map((file) => relative(root, file).split(sep).join("/"))
    .filter((file) => !ORG_KEPT.has(file));
};

describe("the old Settings modal and its banners", () => {
  it.each(Object.keys(LEFTOVERS))("leave 0 of %s in the web app", (name) => {
    expect(hitsIn(SRC).filter((hit) => hit.leftover === name)).toEqual([]);
  });

  it("leave 0 files under lib/settings-modal/", () => {
    expect(modalFiles(SRC).map(rel)).toEqual([]);
  });

  it("leave no page or layout under app/(dashboard)/org/ but the bare redirect", () => {
    expect(oldOrgFiles(SRC)).toEqual([]);
  });

  it("find a planted old org layout", () => {
    const root = mkdtempSync(join(tmpdir(), "old-org-"));
    try {
      const org = join(root, "app", "(dashboard)", "org");
      mkdirSync(join(org, "[orgId]"), { recursive: true });
      writeFileSync(join(org, "page.tsx"), "");
      writeFileSync(join(org, "[orgId]", "layout.tsx"), "");
      expect(oldOrgFiles(root)).toEqual(["[orgId]/layout.tsx"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Controls: a planted leftover of each kind is found, so a zero above
  // means none, not a matcher that never matches.
  it("find each planted leftover", () => {
    const root = mkdtempSync(join(tmpdir(), "old-settings-"));
    try {
      mkdirSync(join(root, "lib", "settings-modal"), { recursive: true });
      writeFileSync(join(root, "lib", "settings-modal", "x.ts"), "");
      writeFileSync(join(root, "a.tsx"), "<DashboardShell />");
      writeFileSync(
        join(root, "b.tsx"),
        'import { PageBanner } from "./page-banner";',
      );
      writeFileSync(
        join(root, "c.tsx"),
        '<PageHeader title="x" character="drop" />',
      );
      writeFileSync(
        join(root, "d.ts"),
        'import { x } from "@/lib/settings-modal/pages";',
      );
      writeFileSync(
        join(root, "e.ts"),
        'import { y } from "./settings-modal/pages";',
      );
      writeFileSync(join(root, "f.tsx"), '<Character name="cloud" />');
      expect(modalFiles(root)).toHaveLength(1);
      expect(
        hitsIn(root)
          .map((hit) => `${hit.file}:${hit.leftover}`)
          .sort(),
      ).toEqual([
        expect.stringMatching(/a\.tsx:DashboardShell$/),
        expect.stringMatching(/b\.tsx:PageBanner$/),
        expect.stringMatching(/c\.tsx:character=$/),
        expect.stringMatching(/d\.ts:an import of lib\/settings-modal$/),
        expect.stringMatching(/e\.ts:an import of lib\/settings-modal$/),
        expect.stringMatching(/f\.tsx:<Character>$/),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
