// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  AvailableOnCloudCard,
  CLOUD_PRICING_URL,
  MAX_CLOUD_POINTS,
} from "./available-on-cloud-card";

describe("AvailableOnCloudCard", () => {
  it("links to pricing in a new tab", () => {
    render(<AvailableOnCloudCard>Share a vault.</AvailableOnCloudCard>);
    expect(screen.getByText("Available on OneCLI Cloud")).toBeInTheDocument();
    expect(screen.getByText("Share a vault.")).toBeInTheDocument();
    const link = screen.getByRole("link", { name: /See OneCLI Cloud/ });
    expect(link).toHaveAttribute("href", CLOUD_PRICING_URL);
    expect(link).toHaveAttribute("href", "https://onecli.sh/pricing");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveAccessibleName(/opens in a new tab/);
  });

  it("renders only the line when given no title or points", () => {
    render(<AvailableOnCloudCard>Share a vault.</AvailableOnCloudCard>);
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("renders the title as a heading and points as a list", () => {
    render(
      <AvailableOnCloudCard
        title="Single sign-on"
        points={["Sign in with your company account", "Join and leave on time"]}
      >
        People sign in with their company account.
      </AvailableOnCloudCard>,
    );
    expect(
      screen.getByRole("heading", { name: "Single sign-on" }),
    ).toBeInTheDocument();
    const items = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(items.map((li) => li.textContent)).toEqual([
      "Sign in with your company account",
      "Join and leave on time",
    ]);
  });

  it(`shows at most ${MAX_CLOUD_POINTS} points`, () => {
    const points = ["one", "two", "three", "four", "five", "six"];
    render(
      <AvailableOnCloudCard points={points}>A line.</AvailableOnCloudCard>,
    );
    const items = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(items).toHaveLength(MAX_CLOUD_POINTS);
    expect(screen.queryByText("five")).toBeNull();
  });

  it("has one link and no button", () => {
    render(
      <AvailableOnCloudCard title="Groups" points={["a"]}>
        A line.
      </AvailableOnCloudCard>,
    );
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
