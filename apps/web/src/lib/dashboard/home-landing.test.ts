import { describe, expect, it } from "vitest";

/**
 * Where "go to this org" ends: the org's 3.0 overview, with no read of its
 * own. The overview asks `/v2/me` and turns a non-member away, so a foreign
 * org id gets the same address as any other.
 */

const { resolveOrgHome } = await import("./home-landing");

describe("resolveOrgHome", () => {
  it("is the org's overview", async () => {
    await expect(resolveOrgHome("org1")).resolves.toBe("/o/org1");
  });

  it("is the same shape for an org the viewer is not in", async () => {
    await expect(resolveOrgHome("org_foreign")).resolves.toBe("/o/org_foreign");
  });
});
