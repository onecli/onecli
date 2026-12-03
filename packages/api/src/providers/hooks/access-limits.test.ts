import { afterEach, describe, expect, it } from "vitest";
import { getAccessLimits, initAccessLimits } from "./access-limits";
import type { SimRuleRow } from "../../services/policy-simulate/load-rules";

const storedRule: SimRuleRow = {
  id: "r",
  logicalId: "r",
  scope: "organization",
  organizationId: "o",
  workspaceId: null,
  status: "published",
  generation: 1,
  priority: 1,
  enabled: true,
  isDefault: false,
  source: "custom",
  name: "limit",
  description: null,
  action: "allow",
  rateLimit: null,
  rateLimitWindow: null,
  requireApproval: false,
  conditions: { repositories: ["a/b"] },
  createdByUserId: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  identities: [],
  targets: [],
};

afterEach(() => initAccessLimits(null));

describe("access limits without a build answer", () => {
  it("permits clearing and refuses a limit with 422", () => {
    initAccessLimits(null);
    const limits = getAccessLimits();
    expect(limits.canonical(null)).toBeNull();
    expect(limits.canonical(undefined)).toBeNull();
    expect(() => limits.canonical({ repositories: ["a/b"] })).toThrowError(
      expect.objectContaining({ code: "UNPROCESSABLE" }),
    );
    expect(() =>
      limits.outside({ repositories: ["a/b"] }, { repositories: ["a/b"] }),
    ).toThrowError(expect.objectContaining({ code: "UNPROCESSABLE" }));
  });

  it("reflects no limits even when a stored limit exists", () => {
    initAccessLimits(null);
    const limits = getAccessLimits();
    // The default never reads rows. A stored object cannot turn a build
    // without enforcement into a claim that a credential is narrowed.
    expect(
      limits.reflect({
        orgRows: [storedRule],
        workspaceRows: [storedRule],
        connectionId: "c",
        principals: { userIds: [], groupIds: [] },
      }),
    ).toEqual({ org: null, effective: null });
  });

  it("installs a build answer and resets to the refusing default", () => {
    const canonical = () => null;
    initAccessLimits({
      canonical,
      outside: () => [],
      reflect: () => ({ org: null, effective: null }),
    });
    expect(getAccessLimits().canonical).toBe(canonical);
    initAccessLimits(null);
    expect(() => getAccessLimits().canonical({ folders: ["/x"] })).toThrow();
  });
});
