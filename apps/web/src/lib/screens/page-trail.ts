/**
 * Paging a `/v2` list from the URL. A cursor only points forward, so the
 * screen remembers the cursors it has walked through in this visit: that
 * is what "Previous" goes back to, and how it knows which rows it shows.
 *
 * `trail[i]` is the cursor of page `i + 1`, and the first page's cursor is
 * always `null`. A link opened straight onto a later page has no trail:
 * the screen then cannot say which page it is on, and offers the first
 * page instead of the previous one.
 */
export type PageTrail = readonly (string | null)[];

export const FIRST_PAGE_TRAIL: PageTrail = [null];

export interface PagePlace {
  /** 1 for the first page. Null when the page was opened from a link. */
  page: number | null;
  /** The page before this one. `undefined`: this is the first page, or it
   *  is not known. */
  previous: string | null | undefined;
}

/** Where `cursor` is on `trail`. */
export const pagePlace = (
  trail: PageTrail,
  cursor: string | null,
): PagePlace => {
  if (cursor === null) return { page: 1, previous: undefined };
  const at = trail.indexOf(cursor);
  if (at <= 0) return { page: null, previous: undefined };
  return { page: at + 1, previous: trail[at - 1] };
};

/** The trail after stepping from `cursor` to the page at `next`. */
export const trailAfterNext = (
  trail: PageTrail,
  cursor: string | null,
  next: string,
): PageTrail => {
  if (cursor === null) return [null, next];
  const at = trail.indexOf(cursor);
  // Opened from a link: this page's number is not known, so neither is the
  // next one's. The trail stays as it was, and both pages offer the first.
  if (at <= 0) return trail;
  return [...trail.slice(0, at + 1), next];
};

/**
 * "1 to 50", or null when the page's place is not known or it has no rows.
 * The API gives no total, so the text never says "of".
 */
export const pageRange = (
  page: number | null,
  pageSize: number,
  rows: number,
): string | null => {
  if (page === null || rows === 0) return null;
  const first = (page - 1) * pageSize + 1;
  return rows === 1 ? `${first}` : `${first} to ${first + rows - 1}`;
};
