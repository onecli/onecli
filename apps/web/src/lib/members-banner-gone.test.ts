import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as sharing from "@private/sharing";
import * as sharingFallback from "../private-fallback/sharing";

// The 3.0 Members screen has no upgrade banner. The old banner and the seam
// that carried it are gone, and nothing may bring them back.
const SRC = path.resolve(import.meta.dirname, "..");
const GONE = /TeamUpgradeBanner|MembersPageBanner|team-upgrade-banner/;

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(ts|tsx)$/.test(name) && full !== import.meta.filename
      ? [full]
      : [];
  });

describe("the members page has no upgrade banner", () => {
  it("neither sharing entry exports one", () => {
    expect(Object.keys(sharing)).not.toContain("MembersPageBanner");
    expect(Object.keys(sharingFallback)).not.toContain("MembersPageBanner");
  });

  it("no source file names the banner", () => {
    const hits = sources(SRC).filter((f) => GONE.test(readFileSync(f, "utf8")));
    expect(hits.map((f) => path.relative(SRC, f))).toEqual([]);
  });
});
