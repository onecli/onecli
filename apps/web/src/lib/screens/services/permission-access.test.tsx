// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Service } from "@/lib/api/v2-services";
import { TOOLTIP_REST_MS } from "@/lib/components/tooltip-rest";
import { PermissionAccess } from "./permission-access";
import { aSummary } from "./service-fixtures";

afterEach(cleanup);

const none = { allow: 0, ask: 0, never: 0 };
const pair = (permissionSummary: Service["permissionSummary"]) => (
  <PermissionAccess
    service={{ name: "Notion", permissionSummary }}
    href="/services?open=svc1"
  />
);
const SPLIT = aSummary({
  service: "never",
  allow: 4,
  never: 6,
  write: { ...none, allow: 4, never: 6 },
});

describe("PermissionAccess", () => {
  it("opens no tooltip where neither side is split: the marks say it", () => {
    render(pair(aSummary({ service: "ask" })));
    act(() => screen.getByRole("link").focus());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("says a split side's levels in words: the bar has only its colours", () => {
    render(pair(SPLIT));
    act(() => screen.getByRole("link").focus());
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Write tools: 4 allowed, 6 blocked.",
    );
  });

  it("says a permission is missing: the grey mark does not say what is wrong", () => {
    render(pair(aSummary({ ungranted: ["write"] })));
    act(() => screen.getByRole("link").focus());
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Write tools are missing a permission.",
    );
  });

  it("stays the same element as a side becomes split, for the panel to give the keyboard back to", () => {
    const { rerender } = render(pair(aSummary()));
    const link = screen.getByRole("link");
    rerender(pair(SPLIT));
    expect(link).toBeInTheDocument();
    expect(link).toBe(screen.getByRole("link"));
  });

  // A refresh can split a pair, or make it plain, at any moment. Radix closes
  // a tooltip for the pointer and for the keyboard in different ways.
  describe.each([
    {
      how: "the pointer",
      on: (link: HTMLElement) => {
        fireEvent.pointerMove(link);
        vi.advanceTimersByTime(TOOLTIP_REST_MS);
      },
      off: (link: HTMLElement) => fireEvent.pointerLeave(link),
    },
    {
      how: "the keyboard",
      on: (link: HTMLElement) => link.focus(),
      off: (link: HTMLElement) => link.blur(),
    },
  ])("as a refresh changes it, with $how", ({ on, off }) => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("opens nothing by itself once left", () => {
      const { rerender } = render(pair(aSummary()));
      const link = screen.getByRole("link");
      act(() => on(link));
      act(() => void off(link));
      rerender(pair(SPLIT));
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("takes the tooltip away with the split, and brings none back by itself", () => {
      const { rerender } = render(pair(SPLIT));
      const link = screen.getByRole("link");
      act(() => on(link));
      expect(screen.getByRole("tooltip")).toBeInTheDocument();
      rerender(pair(aSummary()));
      expect(screen.queryByRole("tooltip")).toBeNull();
      act(() => void off(link));
      rerender(pair(SPLIT));
      expect(screen.queryByRole("tooltip")).toBeNull();
    });
  });
});
