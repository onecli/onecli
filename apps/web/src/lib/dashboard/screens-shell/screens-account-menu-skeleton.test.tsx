// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ScreensAccountMenuSkeleton } from "./screens-account-menu-skeleton";
import { ScreensSidebarSkeleton } from "./screens-sidebar-skeleton";

describe("the account button's skeleton", () => {
  it("is the button's box: its border, its padding and a line for the name and the organization", () => {
    const { container } = render(<ScreensAccountMenuSkeleton />);
    const box = container.firstElementChild;
    expect(box).toHaveClass("border", "p-2");
    // Two lines, each as tall as its words (no fixed height to differ
    // from them).
    const lines = box?.querySelectorAll(".grid > span");
    expect(lines).toHaveLength(2);
    expect(lines?.[1]).toHaveClass("text-xs");
  });

  it("stands at the sidebar skeleton's foot under Docs and Help, at their touch size", () => {
    const { container } = render(<ScreensSidebarSkeleton />);
    const own = render(<ScreensAccountMenuSkeleton />).container.innerHTML;
    expect(container.innerHTML).toContain(own);
    const help = [...container.querySelectorAll("[data-button-skeleton]")];
    expect(help.map((button) => button.textContent)).toEqual(["Docs", "Help"]);
    for (const button of help)
      expect(button).toHaveClass("pointer-coarse:h-11", "h-7");
  });
});
