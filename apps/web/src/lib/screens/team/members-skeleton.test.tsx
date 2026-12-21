// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TEAM_SEARCH_CLASS } from "@/lib/screens/team/team-classes";
import { MembersSkeleton } from "./members-skeleton";

describe("MembersSkeleton", () => {
  it("draws the real title with Invite at the button's size, so the title does not move", () => {
    const { container } = render(<MembersSkeleton />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Team");
    const invite = container.querySelector("[data-button-skeleton]");
    expect(invite?.textContent).toBe("Invite");
    expect(invite?.className).toContain("h-8");
  });

  it("draws the tabs and the search the list stands under", () => {
    const { container } = render(<MembersSkeleton />);
    expect(container.textContent).toContain("Members");
    expect(container.textContent).toContain("Pending");
    const search = [...container.querySelectorAll("[data-slot=skeleton]")].find(
      (shape) => shape.className.includes(TEAM_SEARCH_CLASS),
    );
    expect(search?.className).toContain("h-9");
  });
});
