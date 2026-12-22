import { announceNavigationStart } from "@/lib/navigation-progress/navigation-events";

/**
 * Next calls this as the router starts moving to another page (a link, a
 * `router.push`, Back or Forward), before the new page has rendered. It
 * starts the thin progress bar at the top of the window
 * (`NavigationProgress`), which shows only if the move is still waiting
 * a moment later.
 */
export const onRouterTransitionStart = (url: string): void => {
  announceNavigationStart(url);
};
