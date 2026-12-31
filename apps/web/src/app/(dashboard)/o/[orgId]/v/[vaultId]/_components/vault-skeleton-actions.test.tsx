// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VaultServicesSkeleton } from "./vault-services-skeleton";
import { VaultSessionsSkeleton } from "./vault-sessions-skeleton";

const buttonsOf = (root: HTMLElement) => [
  ...root.querySelectorAll("[data-button-skeleton]"),
];

describe("a vault page's skeleton controls", () => {
  it("Services: the menu at its touch size and Add service at the button's size", () => {
    const [menu, add] = buttonsOf(render(<VaultServicesSkeleton />).container);
    // 44px on a touch screen, as the real menu: the line under it does
    // not move when it lands.
    expect(menu?.className).toContain("pointer-coarse:size-11");
    expect(menu?.className).toContain("size-7");
    expect(add?.textContent).toBe("Add service");
    expect(add?.className).toContain("h-8");
  });

  it("Agent sessions: New agent session at the button's size", () => {
    const [button] = buttonsOf(render(<VaultSessionsSkeleton />).container);
    expect(button?.textContent).toBe("New agent session");
    expect(button?.className).toContain("h-8");
  });
});
