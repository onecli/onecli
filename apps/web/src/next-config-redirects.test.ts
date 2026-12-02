import { describe, expect, it } from "vitest";
import config from "../next.config.js";
import { ORG_TO_SCREENS_REDIRECTS } from "../screens-redirects.js";
import { land, liveRedirects, step } from "./redirect-rules.test-helper";

// Every old organization page moves through `screens-redirects.js`, or,
// for a page only the private build has, through its own list.

describe("redirects from old organization pages", () => {
  it("has no rule of its own left in next.config.js", async () => {
    const shared = new Set(ORG_TO_SCREENS_REDIRECTS.map((r) => r.source));
    const own = (await config.redirects!()).filter(
      (rule) => rule.source.startsWith("/org/") && !shared.has(rule.source),
    );
    expect(own).toEqual([]);
  });

  it("is temporary: every /org rule may move again", async () => {
    const moved = (await liveRedirects()).filter((rule) =>
      rule.source.startsWith("/org/"),
    );
    expect(moved.length).toBeGreaterThan(0);
    expect(moved.every((rule) => rule.permanent === false)).toBe(true);
  });

  it("never sends rules back to an /org address (no loop)", async () => {
    const rules = await liveRedirects();
    expect(land(rules, "/org/o1/policy")).toBe("/o/o1/settings/rules");
  });
});

describe("the first-run steps' address", () => {
  // `/o/<id>/onboarding` is a page of its own. `/onboarding` is the older
  // flow, with a rule of its own above: neither may capture the other.
  it("is moved by no live redirect rule", async () => {
    const rules = await liveRedirects();
    expect(step(rules, "/o/o1/onboarding")).toBeNull();
    expect(step(rules, "/o/o1/onboarding/team")).toBeNull();
    expect(step(rules, "/onboarding/team")).toBe("/onboarding");
  });

  // Checked on behaviour, not on the rule's text: a parametric rule such
  // as `/org/:orgId/:path` -> `/o/:orgId/:path` names no onboarding page
  // yet lands on one. So every address below is followed one hop.
  const OLD_STYLE_EXCEPTIONS = new Map([
    // Deliberate: an old-style /org address for the first-run steps lands
    // on the real page in one hop (screens-redirects.test.ts pins this).
    // It is the same organization, the steps
    // gate themselves, and excluding it from the :path rule would leave a
    // dead old address instead.
    ["/org/o1/onboarding", "/o/o1/onboarding"],
    ["/org/o1/onboarding/team", "/o/o1/onboarding/team"],
  ]);
  const intoOnboarding = (rules: Awaited<ReturnType<typeof liveRedirects>>) => {
    const probes = new Set([
      "/onboarding",
      "/onboarding/team",
      "/w/w1/onboarding",
      ...OLD_STYLE_EXCEPTIONS.keys(),
      ...rules
        .map((rule) => rule.source)
        .filter((source) => !source.includes(":")),
    ]);
    const wrong: string[] = [];
    for (const from of probes) {
      const to = step(rules, from);
      if (to === null || !/^\/o\/[^/]+\/onboarding(\/|$|\?)/.test(to)) continue;
      if (OLD_STYLE_EXCEPTIONS.get(from) !== to) wrong.push(`${from} -> ${to}`);
    }
    return wrong;
  };

  it("is where no redirect lands, but the pinned old-style addresses", async () => {
    const rules = await liveRedirects();
    expect(intoOnboarding(rules)).toEqual([]);
    for (const [from, to] of OLD_STYLE_EXCEPTIONS)
      expect(step(rules, from)).toBe(to);
  });

  it("catches a planted rule that forwards into it (control)", async () => {
    const planted = {
      source: "/onboarding/team",
      destination: "/o/o1/onboarding",
      permanent: false,
    };
    expect(intoOnboarding([planted, ...(await liveRedirects())])).toEqual([
      "/onboarding/team -> /o/o1/onboarding",
    ]);
  });

  it("is proxied nowhere by a rewrite", async () => {
    const fn = (
      config as {
        rewrites?: () => Promise<
          { source: string }[] | Record<string, { source: string }[]>
        >;
      }
    ).rewrites;
    const answer = fn ? await fn() : [];
    const rules = Array.isArray(answer) ? answer : Object.values(answer).flat();
    for (const rule of rules) {
      expect(rule.source.startsWith("/o/")).toBe(false);
      expect(rule.source.startsWith("/:")).toBe(false);
    }
  });
});
