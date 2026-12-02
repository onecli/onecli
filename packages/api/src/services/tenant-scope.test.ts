import { describe, expect, it } from "vitest";

import { isOrgScope, scopeCreate, scopeWhere } from "./tenant-scope";

describe("tenant scope", () => {
  it("a workspace reads its own rows and only organization-level rows of its org", () => {
    expect(scopeWhere({ workspaceId: "w1", organizationId: "o1" })).toEqual({
      OR: [
        { workspaceId: "w1" },
        { organizationId: "o1", scope: "organization" },
      ],
    });
  });

  it("an organization alone reads only organization-level rows", () => {
    expect(scopeWhere({ organizationId: "o1" })).toEqual({
      organizationId: "o1",
      scope: "organization",
    });
  });

  it("a scope naming no tenant is refused, never an unfiltered read", () => {
    expect(() => scopeWhere({})).toThrow();
    expect(() => scopeCreate({})).toThrow();
  });

  it("a write cannot name both tenants", () => {
    expect(() =>
      scopeCreate({ workspaceId: "w1", organizationId: "o1" }),
    ).toThrow();
  });

  it("only a bare organization scope counts as organization level", () => {
    expect(isOrgScope({ organizationId: "o1" })).toBe(true);
    expect(isOrgScope({ organizationId: "o1", workspaceId: "w1" })).toBe(false);
  });
});
