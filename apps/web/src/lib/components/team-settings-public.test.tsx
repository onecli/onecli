// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  GroupsScreen,
  MembersScreen,
  SharedItemScreen,
  SharedItemsScreen,
} from "@/private-fallback/settings";

describe("the team settings pages, in a build without the private folder", () => {
  it.each([
    ["members", MembersScreen],
    ["groups", GroupsScreen],
    ["shared items", SharedItemsScreen],
  ])("the %s page shows the hosted card and no controls", (_name, Screen) => {
    render(<Screen orgId="org-a" />);
    expect(
      screen.getAllByText("Available on OneCLI Cloud").length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a shared item's page, opened from an old link, shows the same card", () => {
    render(<SharedItemScreen orgId="org-a" itemId="s1" />);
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
