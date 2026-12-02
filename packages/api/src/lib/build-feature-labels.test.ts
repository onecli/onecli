import { describe, expect, it } from "vitest";

import { BUILD_FEATURE_LABELS, isBuildFeature } from "./build-feature-labels";

describe("isBuildFeature", () => {
  it("narrows table keys and rejects everything else", () => {
    for (const key of Object.keys(BUILD_FEATURE_LABELS)) {
      expect(isBuildFeature(key)).toBe(true);
    }
    // Plan-only features are not keys: deny-mode, approvals and rate limits
    // stay free on self-host.
    expect(isBuildFeature("policy.deny_mode")).toBe(false);
    expect(isBuildFeature("policy.manual_approval")).toBe(false);
    expect(isBuildFeature("policy.rate_limit")).toBe(false);
  });

  it("rejects names inherited from Object", () => {
    expect(isBuildFeature("toString")).toBe(false);
    expect(isBuildFeature("constructor")).toBe(false);
    expect(isBuildFeature("__proto__")).toBe(false);
  });
});
