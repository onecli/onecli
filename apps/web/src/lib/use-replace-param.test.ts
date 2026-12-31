// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";

/**
 * A tab, search or filter rewrites the URL with a shallow
 * `history.replaceState`, never through the router: a router replace
 * renders the page on the server again, so every click and keystroke would
 * wait on a round trip before the page moved.
 */

const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const { useReplaceParam } = await import("./use-replace-param");

const at = (url: string) => window.history.replaceState(null, "", url);

afterEach(() => {
  at("/");
  vi.restoreAllMocks();
});

describe("useReplaceParam", () => {
  it("sets one param and keeps the rest", () => {
    at("/o/o1/v/v1/services?draft=hi&settings=apps");
    const { result } = renderHook(() => useReplaceParam());
    result.current("tab", "llms");
    expect(window.location.pathname + window.location.search).toBe(
      "/o/o1/v/v1/services?draft=hi&settings=apps&tab=llms",
    );
  });

  it("clears a param, and leaves a bare path when nothing is left", () => {
    at("/o/o1/v/v1/services?tab=llms");
    const { result } = renderHook(() => useReplaceParam());
    result.current("tab", null);
    expect(window.location.pathname + window.location.search).toBe(
      "/o/o1/v/v1/services",
    );
  });

  // Two writes in one tick (Clear filters drops q and category) build on
  // each other, not on a render-time snapshot.
  it("composes writes made in the same tick", () => {
    at("/o/o1/v/v1?settings=apps&q=git&category=dev");
    const { result } = renderHook(() => useReplaceParam());
    result.current("q", null);
    result.current("category", null);
    expect(window.location.search).toBe("?settings=apps");
  });

  it("replaces the entry and never asks the router", () => {
    at("/o/o1/v/v1?settings=apps");
    const replaceState = vi.spyOn(window.history, "replaceState");
    const pushState = vi.spyOn(window.history, "pushState");
    const { result } = renderHook(() => useReplaceParam());
    result.current("tab", "custom");
    expect(replaceState).toHaveBeenCalledWith(
      null,
      "",
      "/o/o1/v/v1?settings=apps&tab=custom",
    );
    expect(pushState).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });
});
