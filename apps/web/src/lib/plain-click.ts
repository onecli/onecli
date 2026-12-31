/**
 * A plain left click, with no key held. Anything else (a new tab, a new
 * window, a download) is the browser's to handle, so a link that moves
 * the page in place lets those through.
 */
export const plainClick = (event: React.MouseEvent): boolean =>
  event.button === 0 &&
  !event.metaKey &&
  !event.ctrlKey &&
  !event.shiftKey &&
  !event.altKey;
