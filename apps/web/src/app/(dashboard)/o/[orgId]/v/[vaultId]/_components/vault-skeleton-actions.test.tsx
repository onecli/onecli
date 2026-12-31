// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ServiceKindFilter } from "./service-kind-words";
import { VaultServicesSkeleton } from "./vault-services-skeleton";
import { VaultSessionsSkeleton } from "./vault-sessions-skeleton";

const buttonsOf = (root: HTMLElement) => [
  ...root.querySelectorAll("[data-button-skeleton]"),
];

describe("a vault's Services while it loads", () => {
  it("All has a label's row over the first service's, and a kind's tab has none", () => {
    const labels = (kind: ServiceKindFilter) =>
      render(<VaultServicesSkeleton kind={kind} />).container.querySelectorAll(
        "tbody th",
      ).length;
    expect(labels(null)).toBe(1);
    expect(labels("llm_key")).toBe(0);
    expect(labels("app")).toBe(0);
  });
});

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
