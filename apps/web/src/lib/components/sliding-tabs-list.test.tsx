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

  it("never reaches past the row's end, which would draw scrollbars", () => {
    const { container } = render(
      <SlidingNav label="Settings pages" links={LINKS} current="apps" />,
    );
    const row = container.querySelector("nav");
    if (!row) throw new Error("no row");
    // A row 607.5px wide: its last tab's rounded end is a pixel past it.
    row.getBoundingClientRect = () => new DOMRect(0, 0, 607.5, 0);
    place(container, "apps", 456, 152);
    fireAll();
    expect(markerOf(container)?.style.left).toBe("456px");
    expect(markerOf(container)?.style.width).toBe("151px");
  });

  it("cannot give its bar something to scroll: the box it is in clips sideways", () => {
    // The marker is placed in whole pixels, so under the last link it can
    // end a pixel past the row. In a bar as wide as its links that pixel
    // would be something to scroll, and a scrollbar would show under them.
    const { container } = render(
      <SlidingNav label="Settings pages" links={LINKS} current="apps" />,
    );
    const marker = markerOf(container);
    const track = marker?.parentElement;
    const bar = track?.parentElement;
    expect(track).toHaveClass("relative", "overflow-x-clip");
    expect(track).toContainElement(
      container.querySelector('nav[aria-label="Settings pages"]'),
    );
    // The bar scrolls (a narrow screen), and holds nothing but that box.
    expect(bar).toHaveClass("overflow-x-auto");
    expect(bar).not.toHaveClass("relative");
    expect(bar?.children).toHaveLength(1);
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

describe("SlidingNav's open link", () => {
  const scrollTo = vi.fn();
  const scrollIntoView = vi.fn();
  // jsdom has no layout: each link is 100px wide, in a bar 200px wide.
  // "general" and "rules" fit it, "apps" at 400px is past its end.
  const PAGES = [
    { key: "general", href: "/general", label: "General" },
    { key: "rules", href: "/rules", label: "Rules" },
    { key: "apps", href: "/apps", label: "Apps" },
  ];
  const lefts: Record<string, number> = {
    "/general": 0,
    "/rules": 100,
    "/apps": 400,
  };
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(
      function (this: HTMLElement) {
        return lefts[this.getAttribute("href") ?? ""] ?? 0;
      },
    );
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(200);
    // jsdom draws nothing, so it scrolls nothing: stand-ins to call.
    HTMLElement.prototype.scrollTo = scrollTo;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    scrollTo.mockClear();
    scrollIntoView.mockClear();
    Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  const barOf = (container: HTMLElement) => {
    const bar = container.firstElementChild;
    if (!(bar instanceof HTMLElement)) throw new Error("no bar drawn");
    return bar;
  };

  it("is scrolled into the bar's view at once on the first draw", () => {
    const { container } = render(
      <SlidingNav label="Pages" links={PAGES} current="apps" />,
    );
    expect(barOf(container).scrollLeft).toBe(300);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("is marked and scrolled into view at once when it is drawn after the bar", () => {
    // Settings while `/v2/me` loads: the open page's tab is not drawn yet.
    const { container, rerender } = render(
      <SlidingNav label="Pages" links={PAGES.slice(0, 2)} current="apps" />,
    );
    const marker = container.querySelector<HTMLElement>(
      'span[aria-hidden="true"]',
    );
    expect(marker?.style.width).toBe("0px");
    expect(barOf(container).scrollLeft).toBe(0);
    rerender(<SlidingNav label="Pages" links={PAGES} current="apps" />);
    expect(marker?.style.left).toBe("400px");
    expect(marker?.style.width).toBe("100px");
    expect(barOf(container).scrollLeft).toBe(300);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("slides into view when the open link changes, either way, and only sideways", () => {
    const { container, rerender } = render(
      <SlidingNav label="Pages" links={PAGES} current="general" />,
    );
    expect(scrollTo).not.toHaveBeenCalled();
    rerender(<SlidingNav label="Pages" links={PAGES} current="apps" />);
    expect(scrollTo).toHaveBeenLastCalledWith({
      left: 300,
      behavior: "smooth",
    });
    // The stand-in scrolls nothing: put the bar where it would now be.
    barOf(container).scrollLeft = 300;
    // Back to the start: "general" is past the left edge.
    rerender(<SlidingNav label="Pages" links={PAGES} current="general" />);
    expect(scrollTo).toHaveBeenLastCalledWith({ left: 0, behavior: "smooth" });
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("jumps rather than slides for a person who asked for less motion", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
    }));
    const { container, rerender } = render(
      <SlidingNav label="Pages" links={PAGES} current="general" />,
    );
    rerender(<SlidingNav label="Pages" links={PAGES} current="apps" />);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(barOf(container).scrollLeft).toBe(300);
  });

  it("does not move when the open link already fits", () => {
    const { container, rerender } = render(
      <SlidingNav label="Pages" links={PAGES} current="general" />,
    );
    rerender(<SlidingNav label="Pages" links={PAGES} current="rules" />);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(barOf(container).scrollLeft).toBe(0);
  });
});

describe("SlidingNav's links on a touch screen", () => {
  it("are a finger's size both ways, also a short word such as All", () => {
    const { getByRole } = render(
      <SlidingNav
        label="Which services"
        links={[
          { key: "all", href: "/all", label: "All" },
          { key: "apps", href: "/apps", label: "Apps" },
        ]}
        current="all"
      />,
    );
    expect(getByRole("link", { name: "All" })).toHaveClass(
      "pointer-coarse:min-w-11",
      "pointer-coarse:pt-3",
      "pointer-coarse:pb-3",
      "justify-center",
      // The floor replaces min-width: auto, so the link must not shrink
      // below its words in a row too narrow for them (it scrolls instead).
      "shrink-0",
    );
  });
});
