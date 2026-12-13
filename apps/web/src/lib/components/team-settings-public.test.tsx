// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  GroupsScreen,
  MembersScreen,
  SharedServiceScreen,
  SharedServicesScreen,
} from "@/private-fallback/settings";

describe("the team settings pages, in a build without the private folder", () => {
  it.each([
    ["members", MembersScreen],
    ["groups", GroupsScreen],
    ["shared services", SharedServicesScreen],
  ])("the %s page shows the hosted card and no controls", (_name, Screen) => {
    render(<Screen orgId="org-a" />);
    expect(
      screen.getAllByText("Available on OneCLI Cloud").length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a shared service's page, opened from an old link, shows the same card", () => {
    render(<SharedServiceScreen orgId="org-a" serviceId="s1" />);
    expect(
      screen.getAllByText("Available on OneCLI Cloud").length,
    ).toBeGreaterThan(0);
    expect(
      screen.getByText(
        "Add a key or an app once, and share it with the vaults you pick.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
