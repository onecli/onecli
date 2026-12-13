// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SlidingNav } from "./sliding-tabs-list";

// The marker under an underlined bar follows the open page, re-measures when
// the row changes size (not only the window), and is gone when no page of
// the bar is open.

const observers: Array<() => void> = [];
const fireAll = () => act(() => observers.forEach((fire) => fire()));

beforeEach(() => {
  observers.length = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        observers.push(cb);
      }
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => vi.unstubAllGlobals());

const LINKS = [
  { key: "general", href: "/general", label: "General" },
  { key: "apps", href: "/apps", label: "Apps" },
];

const markerOf = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('span[aria-hidden="true"]');

const place = (
  container: HTMLElement,
  key: string,
  left: number,
  width: number,
) => {
  const link = container.querySelector<HTMLElement>(`a[href="/${key}"]`);
  if (!link) throw new Error(`no link ${key}`);
  Object.defineProperty(link, "offsetLeft", {
    configurable: true,
    value: left,
  });
  Object.defineProperty(link, "offsetWidth", {
    configurable: true,
    value: width,
  });
};

describe("SlidingNav's marker", () => {
  it("re-measures when the row changes size, not only the window", () => {
    const { container } = render(
      <SlidingNav label="Settings pages" links={LINKS} current="apps" />,
    );
    place(container, "apps", 80, 40);
    fireAll();
    expect(markerOf(container)?.style.left).toBe("80px");
    expect(markerOf(container)?.style.width).toBe("40px");
    // A count loads beside "General": the open link moves right.
    place(container, "apps", 110, 40);
    fireAll();
    expect(markerOf(container)?.style.left).toBe("110px");
  });

  it("is gone when no page of the bar is open", () => {
    const { container, rerender } = render(
      <SlidingNav label="Settings pages" links={LINKS} current="apps" />,
    );
    place(container, "apps", 80, 40);
    fireAll();
    rerender(
      <SlidingNav label="Settings pages" links={LINKS} current={null} />,
    );
    expect(markerOf(container)?.style.width).toBe("0px");
    expect(container.querySelector('[aria-current="page"]')).toBeNull();
  });
});
