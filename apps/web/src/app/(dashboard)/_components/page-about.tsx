"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { InfoHint } from "@/lib/components/info-hint";
import { useInSkeleton } from "@/lib/screens/skeletons/skeleton-scope";
import { PAGE_ABOUT, type PageAboutId } from "./page-about-words";

/** Where this browser remembers that a page's note has been shown. */
export const pageAboutSeenKey = (id: PageAboutId): string =>
  `onecli:page-about-seen:${id}`;

/** How long the first visit's note stays open by itself. */
const FIRST_VISIT_MS = 8000;

const noSubscription = () => () => {};

export interface PageAboutProps {
  id: PageAboutId;
  /** Off for a note that opens only when asked: hover, focus or a press. */
  opensByItself?: boolean;
}

/**
 * A "?" beside a page's title, saying what the page is for. The first
 * time this browser shows the page, the note opens by itself and closes
 * after a few seconds, on Escape, a press elsewhere or the pointer
 * leaving. From then on it opens when asked. It counts as seen once it
 * closes, so a page left early shows it again. Inside the page's skeleton
 * it never opens by itself: the page that replaces the skeleton would
 * open it a second time.
 */
export const PageAbout = ({ id, opensByItself = true }: PageAboutProps) => {
  const [seen, storeSeen] = useLocalStorage(pageAboutSeenKey(id));
  // The server cannot read the browser's storage: it draws the note
  // closed, and the first visit's opening waits for the browser.
  const inBrowser = useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  );
  const inSkeleton = useInSkeleton();
  const [asked, setAsked] = useState(false);
  const firstVisit = opensByItself && inBrowser && !inSkeleton && seen === null;

  useEffect(() => {
    if (!firstVisit) return;
    const close = window.setTimeout(() => storeSeen("1"), FIRST_VISIT_MS);
    return () => window.clearTimeout(close);
  }, [firstVisit, storeSeen]);

  return (
    <InfoHint
      label="About this page"
      open={firstVisit || asked}
      onOpenChange={(open) => {
        if (!open && firstVisit) storeSeen("1");
        setAsked(open);
      }}
    >
      {PAGE_ABOUT[id]}
    </InfoHint>
  );
};
