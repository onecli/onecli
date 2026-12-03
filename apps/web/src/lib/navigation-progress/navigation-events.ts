/**
 * The one signal the navigation progress bar listens for: the router has
 * started moving to another page. `instrumentation-client.ts` sends it
 * from Next's `onRouterTransitionStart`, which runs before the app
 * renders, so a window event carries it rather than shared module state.
 */
export const NAVIGATION_START_EVENT = "onecli:navigation-start";

/**
 * Announces a navigation the router just started. A move to the address
 * already open (a click on the current page's own link) is not one: the
 * address would not change, and nothing would end the bar.
 */
export const announceNavigationStart = (url: string): void => {
  const target = new URL(url, window.location.href);
  const { pathname, search } = window.location;
  if (target.pathname === pathname && target.search === search) return;
  window.dispatchEvent(new Event(NAVIGATION_START_EVENT));
};
