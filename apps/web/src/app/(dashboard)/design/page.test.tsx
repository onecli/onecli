// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { stubMatchMedia } from "@/test/match-media";

/**
 * The design gallery is a review page: on in development and where the
 * server sets DESIGN_GALLERY=1, off in any other production build. With
 * it on, every component block renders from fixed data (no fetch).
 *
 * Off, the page itself renders the not-found page. The real 404 status comes
 * from `proxy.ts` (see `proxy.design-gallery.test.ts`): inside the dashboard
 * layout the page's own `notFound()` arrives after a 200 is sent.
 */

class NotFound extends Error {}

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new NotFound("not found");
  },
}));
vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: "light", setTheme: vi.fn() }),
}));

const { default: DesignPage, metadata } = await import("./page");
const { DesignGallery, GALLERY_SECTIONS } =
  await import("./_components/design-gallery");

// cmdk scrolls the selected row into view; jsdom has no layout to scroll.
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// The sidebar block asks whether the screen is narrow. `unstubAllGlobals`
// below leaves this alone: it is set on `window`, not through `vi`.
beforeEach(stubMatchMedia);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("design gallery", () => {
  it("renders the not-found page in production without the flag", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DESIGN_GALLERY", "");
    expect(() => DesignPage()).toThrow(NotFound);
  });

  it("renders the not-found page when the flag holds anything but 1", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DESIGN_GALLERY", "true");
    expect(() => DesignPage()).toThrow(NotFound);
  });

  // Renders every block of the gallery at once: about 4.7 s alone on a
  // quiet machine, so the default 5 s fails it whenever the machine is busy.
  it("renders every block with the flag on, and makes no request", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DESIGN_GALLERY", "1");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    render(DesignPage());
    expect(
      screen.getByRole("heading", { level: 1, name: "Design gallery" }),
    ).toBeInTheDocument();
    for (const section of GALLERY_SECTIONS) {
      expect(
        screen.getByRole("heading", { level: 2, name: section.name }),
      ).toBeInTheDocument();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 30_000);

  // The answer is the gallery, not the not-found page. It is not drawn a
  // second time here: drawing every block is the case above, 2 to 4 s of
  // it on a busy machine, and this case is about the flag alone.
  it("is the gallery in development with no flag", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DESIGN_GALLERY", "");
    expect(DesignPage().type).toBe(DesignGallery);
  });

  it("asks search engines not to index it", () => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
  });
});
