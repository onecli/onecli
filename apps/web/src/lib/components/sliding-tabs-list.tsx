"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { TabsList } from "@onecli/ui/components/tabs";
import { cn } from "@onecli/ui/lib/utils";
import { prefersReducedMotion } from "@/lib/reduced-motion";
import { InPlaceLink } from "@/lib/components/in-place-link";
import {
  SLIDING_BAR_CLASS,
  SLIDING_ITEM_CLASS,
  SLIDING_ROW_CLASS,
  SLIDING_TRACK_CLASS,
} from "./sliding-bar-classes";

interface Marker {
  left: number;
  width: number;
}

/**
 * The marker's width, kept inside the row. A tab's place is read in whole
 * pixels, and tabs that share a row evenly are fractions wide, so the last
 * tab's rounded end can pass the row's by a pixel. The bar scrolls what
 * does not fit, so that pixel drew scrollbars, which made the bar
 * narrower, which re-measured, which took them away: a flicker. The row's
 * own end is the limit: its box where the tabs fit, its content where
 * they scroll.
 */
const fitted = (track: HTMLElement, left: number, width: number) => {
  const row = track.firstElementChild;
  if (!row) return width;
  const end = Math.max(
    Math.floor(row.getBoundingClientRect().width),
    row.scrollWidth,
  );
  // Nothing measured (no layout): the width as read.
  return end > 0 ? Math.max(0, Math.min(width, end - left)) : width;
};

/**
 * Scrolls the bar sideways so the open item is wholly in view, and only
 * the bar: never the page. Nothing moves when it already fits.
 */
const revealOpen = (bar: HTMLElement, open: HTMLElement, smooth: boolean) => {
  const start = open.offsetLeft;
  const end = start + open.offsetWidth;
  const view = bar.clientWidth;
  let left = bar.scrollLeft;
  if (start < left) left = start;
  else if (end > left + view) left = Math.min(start, end - view);
  else return;
  if (smooth && !prefersReducedMotion())
    bar.scrollTo({ left, behavior: "smooth" });
  else bar.scrollLeft = left;
};

/**
 * The green marker under an underlined bar, measured against the element
 * matching `selector` inside the bar and moved there with a transition.
 * Its place is in the bar's track (`SLIDING_TRACK_CLASS`), the box that
 * holds the row and the marker. Re-measured when `active` or the row's
 * `items` change and whenever the track or its items change size: a tab
 * count that loads, a font that swaps in, the sidebar folding. With nothing
 * matching (no page of the bar is open) there is no marker. The open item
 * is also scrolled into the bar's view: at once the first time it is drawn,
 * smoothly after. It can be drawn late: Settings shows an admin's tabs,
 * the open one among them, only once `/v2/me` names the viewer.
 */
const useSlidingMarker = (active: string, selector: string, items = "") => {
  const barRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const shownRef = useRef(false);
  const [marker, setMarker] = useState<Marker | null>(null);

  const measure = useCallback(() => {
    const track = trackRef.current;
    const open = track?.querySelector<HTMLElement>(selector);
    if (!track || !open) return setMarker(null);
    const left = open.offsetLeft;
    setMarker({ left, width: fitted(track, left, open.offsetWidth) });
  }, [selector]);

  useEffect(measure, [active, items, measure]);
  // Before the paint: the bar is first drawn already scrolled to the open
  // item, never at its start and then moved.
  useLayoutEffect(() => {
    const bar = barRef.current;
    const open = trackRef.current?.querySelector<HTMLElement>(selector);
    if (!bar || !open) return;
    revealOpen(bar, open, shownRef.current);
    shownRef.current = true;
  }, [active, items, selector]);
  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(track);
    // The row's items, again when they change: one tab growing moves
    // every tab after it.
    for (const item of track.querySelectorAll("a, [data-slot=tabs-trigger]"))
      observer.observe(item);
    return () => observer.disconnect();
  }, [items, measure]);

  return { barRef, trackRef, marker };
};

/** The marker itself: slides once it has a place, appears there before. */
const SlidingMarker = ({ marker }: { marker: Marker | null }) => (
  <span
    aria-hidden="true"
    className={cn(
      "bg-brand absolute bottom-0 h-0.5 rounded-none",
      marker && "transition-[left,width] duration-300 ease-out",
    )}
    style={marker ? { left: marker.left, width: marker.width } : { width: 0 }}
  />
);

export interface SlidingNavLink {
  key: string;
  href: string;
  label: string;
  /** Drawn after the label, inside the link: a count, a lock. */
  trailing?: React.ReactNode;
}

export interface SlidingNavProps {
  /** The nav's name for a screen reader, e.g. "Settings pages". */
  label: string;
  links: readonly SlidingNavLink[];
  /** The link of the page on screen, or null when none is. */
  current: string | null;
  /** The links are states of the page on screen (a list's tabs, kept in
   *  `?status=` or `?kind=`): a click moves the address in place, with no
   *  server render to wait for. Left out: each is its own page. */
  inPlace?: boolean;
  className?: string;
}

/**
 * The same underlined bar for pages that are each their own address
 * (Settings, Usage's Summary | Activity): links, not tabs, so there is no tab
 * panel to point at and the open one is `aria-current="page"`. Next's
 * links prefetch, so a pick shows at once. With `inPlace`, the same bar
 * for one page's tabs whose place is in its address.
 */
export const SlidingNav = ({
  label,
  links,
  current,
  inPlace = false,
  className,
}: SlidingNavProps) => {
  const { barRef, trackRef, marker } = useSlidingMarker(
    current ?? "",
    '[aria-current="page"]',
    links.map((link) => link.key).join(" "),
  );
  const Item = inPlace ? InPlaceLink : Link;
  return (
    <div ref={barRef} className={cn(SLIDING_BAR_CLASS, className)}>
      <div ref={trackRef} className={SLIDING_TRACK_CLASS}>
        <nav aria-label={label} className={SLIDING_ROW_CLASS}>
          {links.map((link) => (
            <Item
              key={link.key}
              href={link.href}
              aria-current={link.key === current ? "page" : undefined}
              className={cn(
                SLIDING_ITEM_CLASS,
                link.key === current && "text-foreground",
              )}
            >
              {link.label}
              {link.trailing}
            </Item>
          ))}
        </nav>
        <SlidingMarker marker={marker} />
      </div>
    </div>
  );
};

export type SlidingTabsListProps = React.ComponentProps<typeof TabsList> & {
  /** The open tab's value: the marker moves when it changes. */
  active: string;
};

/**
 * An underlined Radix tab list whose green marker slides from the open tab
 * to the next: one marker for the row instead of a marker a tab. Radix's
 * list underneath keeps the roles and the keyboard. Its hairline runs the
 * width of its box, as `SlidingNav`'s does, not only under the tabs.
 */
export const SlidingTabsList = ({
  active,
  className,
  children,
  ...props
}: SlidingTabsListProps) => {
  const { barRef, trackRef, marker } = useSlidingMarker(
    active,
    '[data-state="active"]',
  );
  return (
    <div ref={barRef} className={SLIDING_BAR_CLASS}>
      <div ref={trackRef} className={SLIDING_TRACK_CLASS}>
        <TabsList
          variant="line"
          className={cn(
            // Each tab's own marker stays off: the one below is the marker.
            // Each tab is the box of a `SlidingNav` link (no top padding, no
            // border), so every bar, and `SlidingBarSkeleton`, is one height.
            "w-full justify-start gap-4 rounded-none border-b p-0 [&_[data-slot=tabs-trigger]]:flex-none [&_[data-slot=tabs-trigger]]:rounded-none [&_[data-slot=tabs-trigger]]:border-0 [&_[data-slot=tabs-trigger]]:px-1 [&_[data-slot=tabs-trigger]]:pt-0 [&_[data-slot=tabs-trigger]]:pb-2.5 pointer-coarse:[&_[data-slot=tabs-trigger]]:pt-3 pointer-coarse:[&_[data-slot=tabs-trigger]]:pb-3 [&_[data-slot=tabs-trigger]]:after:hidden [&_[data-slot=tabs-trigger]]:focus-visible:ring-inset [&_[data-slot=tabs-trigger]]:focus-visible:text-foreground",
            className,
          )}
          {...props}
        >
          {children}
        </TabsList>
        <SlidingMarker marker={marker} />
      </div>
    </div>
  );
};
