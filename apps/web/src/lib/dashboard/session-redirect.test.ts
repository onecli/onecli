import { describe, expect, it } from "vitest";
import { getDashboardRedirect, isOrgless } from "./session-redirect";

const MEMBER_NO_WORKSPACE = { hasOrg: true };
const MEMBER = { hasOrg: true, workspaceId: "w1" };
const NO_ORG = {};

describe("getDashboardRedirect", () => {
  it("sends a person with no organization to create one", () => {
    expect(isOrgless(NO_ORG)).toBe(true);
    expect(getDashboardRedirect(NO_ORG, "/o/o1/vaults")).toBe("/create-org");
    expect(getDashboardRedirect(NO_ORG, "/w/w1")).toBe("/create-org");
    expect(getDashboardRedirect(NO_ORG, "/account")).toBeNull();
  });

  it("keeps a member with no workspace on the 3.0 screens", () => {
    for (const path of ["/o/o1", "/o/o1/vaults", "/o/o1/v/v1", "/o/o1/a/a1"]) {
      expect(getDashboardRedirect(MEMBER_NO_WORKSPACE, path)).toBeNull();
    }
  });

  it("keeps them on the old org pages and the account, as before", () => {
    expect(
      getDashboardRedirect(MEMBER_NO_WORKSPACE, "/org/o1/team"),
    ).toBeNull();
    expect(getDashboardRedirect(MEMBER_NO_WORKSPACE, "/org")).toBeNull();
    expect(getDashboardRedirect(MEMBER_NO_WORKSPACE, "/account")).toBeNull();
  });

  it("still sends them to the org index from a workspace URL or a look-alike", () => {
    expect(getDashboardRedirect(MEMBER_NO_WORKSPACE, "/w/w1")).toBe("/org");
    expect(getDashboardRedirect(MEMBER_NO_WORKSPACE, "/o")).toBe("/org");
    expect(getDashboardRedirect(MEMBER_NO_WORKSPACE, "/onboarding")).toBe(
      "/org",
    );
  });

  it("never moves a member who has a workspace", () => {
    for (const path of ["/o/o1", "/w/w1", "/org/o1/team", "/account"]) {
      expect(getDashboardRedirect(MEMBER, path)).toBeNull();
    }
  });
});
