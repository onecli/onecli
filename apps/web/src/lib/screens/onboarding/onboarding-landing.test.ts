import { describe, expect, it } from "vitest";
import { onboardingLanding } from "./onboarding-landing";

describe("onboardingLanding", () => {
  it("sends the account the session just made to its first-run steps", () => {
    expect(
      onboardingLanding({
        madeOwnOrganization: true,
        organizationId: "o1",
        workspaceId: "v1",
      }),
    ).toBe("/o/o1/onboarding?vault=v1");
  });

  it.each([
    ["the field missing", { organizationId: "o1", workspaceId: "v1" }],
    [
      "false",
      { madeOwnOrganization: false, organizationId: "o1", workspaceId: "v1" },
    ],
    [
      "the word true",
      { madeOwnOrganization: "true", organizationId: "o1", workspaceId: "v1" },
    ],
    [
      "the number 1",
      { madeOwnOrganization: 1, organizationId: "o1", workspaceId: "v1" },
    ],
    ["no organization", { madeOwnOrganization: true, workspaceId: "v1" }],
    ["no vault", { madeOwnOrganization: true, organizationId: "o1" }],
    [
      "an empty vault",
      { madeOwnOrganization: true, organizationId: "o1", workspaceId: "" },
    ],
    [
      "an organization that is not text",
      { madeOwnOrganization: true, organizationId: 7, workspaceId: "v1" },
    ],
  ])("is nothing for %s", (_name, session) => {
    expect(onboardingLanding(session)).toBeNull();
  });

  it("keeps an odd id inside its own part of the address", () => {
    const path = onboardingLanding({
      madeOwnOrganization: true,
      organizationId: "o/../x",
      workspaceId: "v1&next=//evil.test",
    });
    expect(path).toBe(
      "/o/o%2F..%2Fx/onboarding?vault=v1%26next%3D%2F%2Fevil.test",
    );
  });
});
