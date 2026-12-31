// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The bar at the top of the window: nothing for a move that lands at once,
 * a bar for one that waits, gone when the address changes, and never stuck
 * on screen.
 */

const url = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { path: "/o/o1", search: "" };
  return {
    state,
    listeners,
    land: (path: string, search = "") => {
      state.path = path;
      state.search = search;
      for (const listener of listeners) listener();
    },
  };
});

const useUrl = () =>
  useSyncExternalStore(
    (listener) => {
      url.listeners.add(listener);
      return () => url.listeners.delete(listener);
    },
    () => `${url.state.path}?${url.state.search}`,
  );

vi.mock("next/navigation", () => ({
  usePathname: () => useUrl().split("?")[0],
  useSearchParams: () => new URLSearchParams(useUrl().split("?")[1]),
}));

const { NavigationProgress, SHOW_AFTER_MS, GIVE_UP_AFTER_MS } =
  await import("./navigation-progress");
const { announceNavigationStart, NAVIGATION_START_EVENT } =
  await import("./navigation-events");

const phase = () =>
  document
    .querySelector('[data-slot="navigation-progress"]')
    ?.getAttribute("data-phase");

const start = () =>
  act(() => {
    window.dispatchEvent(new Event(NAVIGATION_START_EVENT));
  });

const wait = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

beforeEach(() => {
  vi.useFakeTimers();
  url.state.path = "/o/o1";
  url.state.search = "";
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  url.listeners.clear();
});

describe("NavigationProgress", () => {
  it("draws nothing for a move that lands before it would show", async () => {
    render(<NavigationProgress />);
    expect(phase()).toBe("idle");
    await start();
    await wait(SHOW_AFTER_MS - 50);
    expect(phase()).toBe("waiting");
    await act(() => url.land("/o/o1/vaults"));
    expect(phase()).toBe("idle");
    // The timer it had set does nothing once the page has landed.
    await wait(SHOW_AFTER_MS);
    expect(phase()).toBe("idle");
  });

  it("shows for a move that waits, then fills and goes when the page lands", async () => {
    render(<NavigationProgress />);
    await start();
    await wait(SHOW_AFTER_MS);
    expect(phase()).toBe("loading");
    await act(() => url.land("/o/o1/usage", "range=7d"));
    expect(phase()).toBe("finishing");
    await wait(1_000);
    expect(phase()).toBe("idle");
  });

  it("a change of search alone ends it too", async () => {
    render(<NavigationProgress />);
    await start();
    await wait(SHOW_AFTER_MS);
    await act(() => url.land("/o/o1", "tab=activity"));
    expect(phase()).toBe("finishing");
  });

  it("stays up across a second click while the first is still loading", async () => {
    render(<NavigationProgress />);
    await start();
    await wait(SHOW_AFTER_MS);
    await start();
    // No flicker back to hidden: it is the same wait to the person.
    expect(phase()).toBe("loading");
  });

  it("gives up on a move that never lands", async () => {
    render(<NavigationProgress />);
    await start();
    await wait(GIVE_UP_AFTER_MS);
    expect(phase()).toBe("idle");
  });

  it("is decoration: hidden from assistive tech, and nothing to click", () => {
    render(<NavigationProgress />);
    const bar = document.querySelector('[data-slot="navigation-progress"]');
    expect(bar).toHaveAttribute("aria-hidden", "true");
    expect(bar).toHaveClass("pointer-events-none");
  });
});

describe("announceNavigationStart", () => {
  it("announces a move to another address, and not one to the same", () => {
    window.history.replaceState(null, "", "/o/o1/vaults?view=list");
    const heard = vi.fn();
    window.addEventListener(NAVIGATION_START_EVENT, heard);
    announceNavigationStart("/o/o1/vaults?view=list");
    expect(heard).not.toHaveBeenCalled();
    announceNavigationStart("/o/o1/vaults");
    announceNavigationStart(`${window.location.origin}/o/o1/usage`);
    expect(heard).toHaveBeenCalledTimes(2);
    window.removeEventListener(NAVIGATION_START_EVENT, heard);
  });
});
