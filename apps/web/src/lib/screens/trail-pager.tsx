"use client";

import { useState } from "react";
import { ListPager } from "./list-pager";
import {
  FIRST_PAGE_TRAIL,
  pagePlace,
  pageRange,
  trailAfterNext,
  type PageTrail,
} from "./page-trail";

export interface TrailPagerProps {
  /** What the list holds, for the labels: "identities". */
  noun: string;
  /** Names the list: another list (another vault) starts at its first
   *  page again. */
  listKey: string;
  pageSize: number;
  /** `?cursor=` of the page on screen, or null for the first. */
  cursor: string | null;
  /** How many rows the page on screen has. */
  rows: number;
  nextCursor: string | null;
  /** The rows are the last page's, and this page is loading. */
  stale: boolean;
  /** The URL of this list at another page. */
  hrefOf: (cursor: string | null) => string;
}

/**
 * Previous and Next for one cursor-paged list, with the cursors the person
 * walked through in this visit, so Previous has somewhere to go. Drawn
 * only when there is another page either way.
 */
export const TrailPager = ({
  noun,
  listKey,
  pageSize,
  cursor,
  rows,
  nextCursor,
  stale,
  hrefOf,
}: TrailPagerProps) => {
  const [walked, setWalked] = useState<{ key: string; trail: PageTrail }>({
    key: listKey,
    trail: FIRST_PAGE_TRAIL,
  });
  const trail = walked.key === listKey ? walked.trail : FIRST_PAGE_TRAIL;
  const place = pagePlace(trail, cursor);
  if (cursor === null && nextCursor === null) return null;
  return (
    <ListPager
      noun={noun}
      range={pageRange(place.page, pageSize, rows)}
      loading={stale}
      previousHref={
        place.previous === undefined ? null : hrefOf(place.previous)
      }
      firstHref={place.page === null ? hrefOf(null) : null}
      nextHref={nextCursor && !stale ? hrefOf(nextCursor) : null}
      onNext={() => {
        if (nextCursor)
          setWalked({
            key: listKey,
            trail: trailAfterNext(trail, cursor, nextCursor),
          });
      }}
    />
  );
};
