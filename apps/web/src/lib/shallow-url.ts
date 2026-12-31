/**
 * Moves the address bar on the page the person is on, without asking the
 * server for anything: for state that lives in the URL but that no server
 * component reads (a tab, a filter, a search, a list's page).
 *
 * `router.push` would fetch the page's server render again for every one
 * of those, and the screen would sit frozen on the old tab until it came
 * back. The native history calls are Next's documented shallow update:
 * Next keeps `useSearchParams` and `usePathname` in step with them, copies
 * its own entry state onto the `null` we pass, and Back and Forward restore
 * them like any other entry. So the screen re-renders from the new URL on
 * the click.
 *
 * Only ever for the same page: a different route needs `<Link>` or
 * `router.push`, which load it.
 */

/** A new history entry: Back returns to the state before (a tab, a page
 *  of a list, a filter). A move to the address already shown adds none: a
 *  tab reports its change on the press and again on the focus that
 *  follows, and one click must be one step back. */
export const pushUrl = (href: string): void => {
  if (new URL(href, window.location.href).href === window.location.href) {
    return;
  }
  window.history.pushState(null, "", href);
};

/** The same history entry, rewritten: for state Back should skip (a search
 *  being typed, a view toggle). */
export const replaceUrl = (href: string): void => {
  window.history.replaceState(null, "", href);
};
