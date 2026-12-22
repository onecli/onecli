/**
 * What the Add service dialogs share around their body: the vault's and the
 * shared services'. Wide enough for four app tiles a row, each with room for two words of a
 * name on a line, and scrolling
 * inside the screen.
 */
export const ADD_SERVICE_DIALOG_CLASS =
  "max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[800px]";

/**
 * The dialog's `onEscapeKeyDown`. An inline line (an LLM key's input,
 * marked `data-takes-escape`) takes Escape for itself: it puts the line
 * back, and the dialog stays open. The dialog hears Escape first, so the
 * line cannot stop it on its own.
 */
export const keepEscapeForLine = (event: KeyboardEvent) => {
  const from = event.target;
  if (from instanceof Element && from.closest("[data-takes-escape]"))
    event.preventDefault();
};
