/**
 * A callback ref that moves the keyboard to its element when it is drawn:
 * what a click just produced (a result, an error), so the next Tab starts
 * there instead of at the top of the page, and the control that was
 * clicked can leave without the keyboard falling back to the page. The
 * element needs `tabIndex={-1}`.
 */
export const focusOnMount = (node: HTMLElement | null) => node?.focus();
