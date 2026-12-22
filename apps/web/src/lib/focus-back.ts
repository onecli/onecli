/**
 * A dialog, a sheet or a panel has closed: the keyboard goes back to
 * `element`, the control that opened it, while that control is still on
 * the page. One that left with what the dialog did (a row deleted, a
 * button swapped for another) is left alone, and the keyboard goes where
 * the dialog leaves it.
 *
 * Pass it the close event (`onCloseAutoFocus`): it is prevented only when
 * the keyboard is moved here.
 */
export const giveFocusBack = (event: Event, element: HTMLElement | null) => {
  if (!element?.isConnected) return;
  event.preventDefault();
  element.focus();
};
