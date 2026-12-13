/**
 * jsdom has no media queries, and the `sidebar` component asks one (is the
 * screen narrow?) on mount. Call this in a suite that renders it: every
 * query answers "no", so the sidebar draws its wide-screen form.
 *
 * Not in the shared setup on purpose: code that checks whether
 * `matchMedia` exists (the icon loop's reduced-motion check) keeps its
 * own answer in every other suite.
 */
export const stubMatchMedia = (): void => {
  window.matchMedia = (query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
};
