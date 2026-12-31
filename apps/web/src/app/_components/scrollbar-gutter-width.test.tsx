// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScrollbarGutterWidth } from "./scrollbar-gutter-width";

const html = document.documentElement;
/** The page's width, as the layout would give it. */
let pageWidth = 1425;
let observed: ResizeObserverCallback | null = null;

beforeEach(() => {
  pageWidth = 1425;
  vi.stubGlobal("innerWidth", 1440);
  vi.spyOn(html, "getBoundingClientRect").mockImplementation(
    () => ({ width: pageWidth }) as DOMRect,
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        observed = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  html.style.removeProperty("--scrollbar-gutter-width");
  document.body.removeAttribute("data-scroll-locked");
  observed = null;
});

const resized = () => observed?.([], {} as ResizeObserver);

describe("ScrollbarGutterWidth", () => {
  it("keeps the room the page keeps for its scrollbar on <html>", () => {
    render(<ScrollbarGutterWidth />);
    expect(html.style.getPropertyValue("--scrollbar-gutter-width")).toBe(
      "15px",
    );
  });

  it("reads it again when the page's width changes, as a zoom does", () => {
    render(<ScrollbarGutterWidth />);
    pageWidth = 1428;
    resized();
    expect(html.style.getPropertyValue("--scrollbar-gutter-width")).toBe(
      "12px",
    );
  });

  it("keeps the last one while the page is locked, when the room is given back", () => {
    render(<ScrollbarGutterWidth />);
    document.body.setAttribute("data-scroll-locked", "1");
    pageWidth = 1440;
    resized();
    expect(html.style.getPropertyValue("--scrollbar-gutter-width")).toBe(
      "15px",
    );
  });

  it("is 0 where the scrollbar floats over the page", () => {
    pageWidth = 1440;
    render(<ScrollbarGutterWidth />);
    expect(html.style.getPropertyValue("--scrollbar-gutter-width")).toBe("0px");
  });
});
