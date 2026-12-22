/**
 * The Overview's header, shared by the page and its skeleton so the page
 * lands where the skeleton stood. From a tablet up: the tile and name on
 * the left, the menu and Share on the right, on one line. On a phone the
 * name takes a line of its own and the controls stand under it at the
 * right: beside them the name had a few letters' room and broke mid-word.
 */
export const VAULT_HEADER_CLASS =
  "flex items-start justify-between gap-4 max-sm:flex-wrap max-sm:gap-y-3";

/** The tile, the name and its "?": the whole line on a phone. */
export const VAULT_HEADER_TITLE_CLASS =
  "flex min-w-0 items-center gap-3 max-sm:basis-full";

/** The menu and Share. On a phone, at the end of their own line, and no
 *  line at all for a person who gets neither. */
export const VAULT_HEADER_ACTIONS_CLASS =
  "flex shrink-0 items-center gap-2 max-sm:ml-auto max-sm:empty:hidden";
