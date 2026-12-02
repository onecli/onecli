// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup } from "@testing-library/react";

// ── The brand logo on the standalone screens ────────────────────────────────
//
// The standalone screens all open with the
// same logo block: the light and dark variants, each shown in one theme only,
// at 140×30 and preloaded. Every prop `next/image` receives is written out as
// an attribute, so a changed size, alt text, theme class or preload flag on
// any screen fails here.

vi.mock("next/image", () => ({
  default: ({
    src,
    alt,
    width,
    height,
    preload,
    className,
  }: {
    src: string;
    alt: string;
    width: number;
    height: number;
    preload?: boolean;
    className?: string;
  }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt={alt}
      width={width}
      height={height}
      data-preload={String(Boolean(preload))}
      className={className}
    />
  ),
}));

import { BrandLogo } from "./brand-logo";
import { BrandWordmark } from "./brand-wordmark";

// React writes `src` last on an <img>, whatever order the props come in.
const LOGO =
  '<div class="mb-8">' +
  '<span class="inline-flex shrink-0">' +
  '<img alt="OneCLI" width="140" height="30" data-preload="true" class="dark:hidden" src="/onecli-full-logo.png">' +
  '<img alt="OneCLI" width="140" height="30" data-preload="true" class="hidden dark:block" src="/onecli-full-logo-dark.png">' +
  "</span>" +
  "</div>";

afterEach(() => {
  cleanup();
});

describe("BrandLogo", () => {
  it("renders the light and dark logo, one per theme", () => {
    const { container } = render(<BrandLogo />);
    expect(container.innerHTML).toBe(LOGO);
  });
});

describe("BrandWordmark", () => {
  it("keeps the drawing's 6908 x 1496 shape at any width", () => {
    const { container } = render(<BrandWordmark width={104} />);
    const sizes = [...container.querySelectorAll("img")].map((img) => [
      img.getAttribute("width"),
      img.getAttribute("height"),
      img.dataset.preload,
    ]);
    expect(sizes).toEqual([
      ["104", "23", "false"],
      ["104", "23", "false"],
    ]);
  });
});
