/**
 * This Settings page while it loads. Its own boundary, not only the one
 * on `(tabs)`: Next prefetches a page down to a boundary inside it, so
 * this one makes the tab's click instant.
 */
export { default } from "../loading";
