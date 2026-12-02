import { describe, expect, it } from "vitest";
import {
  MODAL_PAGE_MOVES,
  ORG_PAGE_MOVES,
  ORG_TO_SCREENS_REDIRECTS,
} from "../screens-redirects.js";
import { land, liveRedirects } from "./redirect-rules.test-helper";

/**
 * The old organization URLs, through the live `redirects()` and Next's own
 * matcher: where each old address lands, which old pages stay put, and
 * the edges of the pattern that keeps them.
 */

describe("old organization URLs", () => {
  it.each([
    ["/org/o1", "/o/o1"],
    ["/org/o1/usage", "/o/o1/usage"],
    ["/org/o1/workspaces", "/o/o1/vaults"],
    ["/org/o1/settings", "/o/o1/settings"],
    ["/org/o1/settings/general", "/o/o1/settings/general"],
    ["/org/o1/settings/org-api-keys", "/o/o1/settings/api-keys"],
    ["/org/o1/settings/global-connections", "/o/o1/vaults"],
    ["/org/o1/settings/global-connections/llms", "/o/o1/vaults"],
    ["/org/o1/settings/global-connections/apps/github", "/o/o1/vaults"],
    ["/org/o1/global-connections", "/o/o1/vaults"],
    ["/org/o1/global-connections/apps/github", "/o/o1/vaults"],
    // People and sign-in moved to their 3.0 Settings pages.
    ["/org/o1/team", "/o/o1/settings/members"],
    ["/org/o1/groups", "/o/o1/settings/groups"],
    ["/org/o1/settings/domains", "/o/o1/settings/sign-in"],
    // Organization rules have their 3.0 page.
    ["/org/o1/settings/policy", "/o/o1/settings/rules"],
    ["/org/o1/policy", "/o/o1/settings/rules"],
    ["/org/o1/settings/policy?tab=x", "/o/o1/settings/rules?tab=x"],
  ])("%s lands on %s", async (from, to) => {
    expect(land(await liveRedirects(), from)).toBe(to);
  });

  it("leaves every other modal page open where it is", async () => {
    const rules = await liveRedirects();
    for (const path of [
      "/o/o1?settings=",
      "/o/o1?settings=membersx",
      "/w/w1?settings=members",
    ]) {
      expect(land(rules, path)).toBe(path);
    }
  });

  it("moves a near miss of a two-segment name", async () => {
    const rules = await liveRedirects();
    expect(land(rules, "/org/o1/teams")).toBe("/o/o1/teams");
    expect(land(rules, "/org/o1/settings")).toBe("/o/o1/settings");
  });

  it("leaves the new screens and every other address alone", async () => {
    const rules = await liveRedirects();
    for (const path of [
      "/o/o1",
      "/o/o1/vaults",
      "/o/o1/v/v1",
      "/o/o1/settings",
      "/o/o1/settings/api-keys",
      "/org",
      "/organic/o1",
      "/w/w1",
      "/w/w1/install",
      "/account",
    ]) {
      expect(land(rules, path)).toBe(path);
    }
  });

  it("leaves the first-run steps where they are", async () => {
    const rules = await liveRedirects();
    expect(land(rules, "/o/o1/onboarding")).toBe("/o/o1/onboarding");
    // An old-style address for them lands on the real one, in one hop.
    expect(land(rules, "/org/o1/onboarding")).toBe("/o/o1/onboarding");
  });

  it("keeps the organization of the old address, and no other", async () => {
    const rules = await liveRedirects();
    expect(land(rules, "/org/o2/workspaces")).toBe("/o/o2/vaults");
    expect(land(rules, "/org/o2/usage")).toBe("/o/o2/usage");
  });

  it("is first in redirects(), temporary, and stays on this site", async () => {
    const rules = await liveRedirects();
    expect(rules.slice(0, ORG_TO_SCREENS_REDIRECTS.length)).toEqual(
      ORG_TO_SCREENS_REDIRECTS,
    );
    for (const rule of ORG_TO_SCREENS_REDIRECTS) {
      expect(rule.permanent).toBe(false);
      // Into the organization, or the person's own page.
      expect(
        rule.destination.startsWith("/o/:orgId") ||
          rule.destination === "/account?settings=",
      ).toBe(true);
    }
  });

  it("moves every old page, each once", () => {
    const froms = ORG_PAGE_MOVES.map(([from]) => from);
    expect(new Set(froms).size).toBe(froms.length);
    expect(MODAL_PAGE_MOVES.map(([page]) => page)).toEqual([
      "members",
      "security",
      "api-keys",
      "shared-apps",
      "workspaces",
      "general",
      "rules",
    ]);
  });
});
