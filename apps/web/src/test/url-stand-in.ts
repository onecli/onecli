import { useSyncExternalStore } from "react";
import { vi } from "vitest";

/**
 * Test only: a stand-in for the address a screen reads and moves.
 *
 * The two ways to move are kept apart, because they are not the same to a
 * person. The router (`router.push`, `router.replace`) is a real
 * navigation: it loads the page it names. The shallow pair (`pushUrl`,
 * `replaceUrl` of `lib/shallow-url`) changes the address in place and
 * loads nothing. A tab, a filter or a page of a list is shallow. Leaving
 * for another page needs the router. So a test asserts the one the screen
 * must call, and that the other was not called.
 *
 * Both change the address the screen reads back through
 * `useSearchParams`, as the real ones do.
 *
 * In a test file:
 *
 *   const nav = await vi.hoisted(async () =>
 *     (await import("@/test/url-stand-in")).urlStandIn(),
 *   );
 *   vi.mock("next/navigation", async () =>
 *     (await import("@/test/url-stand-in")).navigationOf(nav, "/o/o1/usage"),
 *   );
 *   vi.mock("@/lib/shallow-url", async () =>
 *     (await import("@/test/url-stand-in")).shallowUrlOf(nav),
 *   );
 */
export const urlStandIn = () => {
  const listeners = new Set<() => void>();
  const state = { search: "" };
  const go = (href: string) => {
    const at = href.indexOf("?");
    state.search = at === -1 ? "" : href.slice(at);
    for (const listener of listeners) listener();
  };
  const router = { push: vi.fn(go), replace: vi.fn(go) };
  const shallow = { push: vi.fn(go), replace: vi.fn(go) };
  return {
    /** The address's query, as the screen reads it. */
    state,
    listeners,
    /** Where a test starts: sets the address, and counts as no move. */
    start: (search: string) => {
      state.search = search;
    },
    /** A real navigation: `useRouter()`'s pair. */
    router,
    /** A move in place: `pushUrl` and `replaceUrl`. */
    shallow,
    /** Forgets every move and every reader. For `afterEach`. */
    reset: () => {
      for (const move of [
        router.push,
        router.replace,
        shallow.push,
        shallow.replace,
      ])
        move.mockClear();
      listeners.clear();
      state.search = "";
    },
  };
};

export type UrlStandIn = ReturnType<typeof urlStandIn>;

/** What `next/navigation` is in a test that reads `nav`. */
export const navigationOf = (nav: UrlStandIn, pathname: string) => ({
  useRouter: () => nav.router,
  usePathname: () => pathname,
  useSearchParams: () =>
    new URLSearchParams(
      useSyncExternalStore(
        (listener) => {
          nav.listeners.add(listener);
          return () => nav.listeners.delete(listener);
        },
        () => nav.state.search,
      ),
    ),
});

/** What `@/lib/shallow-url` is in a test that reads `nav`. */
export const shallowUrlOf = (nav: UrlStandIn) => ({
  pushUrl: nav.shallow.push,
  replaceUrl: nav.shallow.replace,
});
