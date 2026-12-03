// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/screens/org-rules/org-rules-page", () => ({
  OrgRulesPage: () => <p>the rules</p>,
}));

const { OrgRulesPageBody } = await import("./org-rules-page-body");

describe("the organization rules page", () => {
  // The Settings tabs name the page: no trail, no title of its own.
  it("is the rules alone, under the tabs", () => {
    render(<OrgRulesPageBody />);
    expect(screen.getByText("the rules")).toBeInTheDocument();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.queryByRole("link", { name: "Settings" })).toBeNull();
  });
});
