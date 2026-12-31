// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VaultsGrid } from "./vaults-grid";
import { VaultsScreenSkeleton } from "./vaults-screen-skeleton";

const noop = () => undefined;

describe("VaultsScreenSkeleton", () => {
  it("draws New vault at the button's own size, so the title does not move", () => {
    const { container } = render(<VaultsScreenSkeleton />);
    const action = container.querySelector("[data-button-skeleton]");
    expect(action?.textContent).toBe("New vault");
    // The button's height (h-8), never a taller block that pushes the
    // header and centres the title lower.
    expect(action?.className).toContain("h-8");
    expect(action?.className).not.toContain("h-9");
  });

  it("is the same grid of cards as the grid's own wait", () => {
    const page = render(<VaultsScreenSkeleton />).container;
    const grid = render(
      <VaultsGrid
        orgId="o1"
        vaults={undefined}
        showNewCard={false}
        onNewVault={noop}
        onRename={noop}
        onDelete={noop}
      />,
    ).container;
    const cards = (root: HTMLElement) =>
      [...root.querySelectorAll("ul > li")].map((li) => li.innerHTML);
    expect(cards(grid).length).toBeGreaterThan(0);
    expect(cards(grid)).toEqual(cards(page));
  });

  it("draws the view toggle as its two items, each 12px either side of its icon", () => {
    const { container } = render(<VaultsScreenSkeleton />);
    const toggle = container.querySelector("[data-toggle-skeleton]");
    expect(toggle).toHaveClass("h-8", "w-fit");
    const items = [...(toggle?.children ?? [])];
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item).toHaveClass("px-3", "border-y", "border-r");
      expect(item.querySelector("svg")).toHaveClass("size-4");
    }
  });
});
