// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SourceListSkeleton } from "./source-list-skeleton";
import { SOURCE_PROVIDERS } from "./source-providers";

describe("SourceListSkeleton", () => {
  it("draws each row's Connect at the row's button size (sm), so a row is as tall as it lands", () => {
    const { container } = render(<SourceListSkeleton />);
    const buttons = [...container.querySelectorAll("[data-button-skeleton]")];
    expect(buttons).toHaveLength(SOURCE_PROVIDERS.length);
    for (const button of buttons) {
      expect(button.textContent).toBe("Connect");
      expect(button.className).toContain("h-7");
    }
  });

  it("keeps the words' block as tall as a name over its text-xs line (16 + 4 + 12 + 4)", () => {
    const { container } = render(<SourceListSkeleton />);
    const words = container.querySelector(".basis-56");
    expect(words?.className).toContain("gap-1 ");
    expect(words?.className).toContain("py-0.5");
  });
});
