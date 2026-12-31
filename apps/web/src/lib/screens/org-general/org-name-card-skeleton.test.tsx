// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ORG_NAME_LINE } from "./org-general-words";
import { OrgNameCardSkeleton } from "./org-name-card-skeleton";

describe("OrgNameCardSkeleton", () => {
  it("draws the owner's own line, so it wraps where the card's does", () => {
    render(<OrgNameCardSkeleton />);
    expect(screen.getByText(ORG_NAME_LINE)).toBeInTheDocument();
  });

  it("holds the owner's Cancel and Save at the buttons' size", () => {
    const { container } = render(<OrgNameCardSkeleton />);
    const buttons = [...container.querySelectorAll("[data-button-skeleton]")];
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Cancel",
      "Save",
    ]);
  });
});
