import { describe, expect, it } from "vitest";
import { getDashboardRedirect, isOrgless } from "./session-redirect";

const MEMBER_NO_VAULT = { hasOrg: true };
const MEMBER = { hasOrg: true, workspaceId: "w1" };
const NO_ORG = {};

describe("getDashboardRedirect", () => {
  it("sends a person with no organization to create one", () => {
    expect(isOrgless(NO_ORG)).toBe(true);
    expect(getDashboardRedirect(NO_ORG, "/o/o1/vaults")).toBe("/create-org");
    expect(getDashboardRedirect(NO_ORG, "/account")).toBeNull();
  });

  it("keeps a member with no vault on the screens", () => {
    for (const path of ["/o/o1", "/o/o1/vaults", "/o/o1/v/v1"]) {
      expect(getDashboardRedirect(MEMBER_NO_VAULT, path)).toBeNull();
    }
  });

  it("keeps them on the old org pages and the account, as before", () => {
    expect(getDashboardRedirect(MEMBER_NO_VAULT, "/org/o1/team")).toBeNull();
    expect(getDashboardRedirect(MEMBER_NO_VAULT, "/org")).toBeNull();
    expect(getDashboardRedirect(MEMBER_NO_VAULT, "/account")).toBeNull();
  });

  it("still sends them to the org index from a look-alike", () => {
    expect(getDashboardRedirect(MEMBER_NO_VAULT, "/o")).toBe("/org");
    expect(getDashboardRedirect(MEMBER_NO_VAULT, "/onboarding")).toBe("/org");
  });

  it("never moves a member who has a vault", () => {
    for (const path of ["/o/o1", "/org/o1/team", "/account"]) {
      expect(getDashboardRedirect(MEMBER, path)).toBeNull();
    }
  });
});
