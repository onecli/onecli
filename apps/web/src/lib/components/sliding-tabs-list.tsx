"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { TabsList } from "@onecli/ui/components/tabs";
import { cn } from "@onecli/ui/lib/utils";
import { InPlaceLink } from "@/lib/components/in-place-link";
import {
  SLIDING_BAR_CLASS,
  SLIDING_ITEM_CLASS,
  SLIDING_ROW_CLASS,
} from "./sliding-bar-classes";

interface Marker {
  left: number;
  width: number;
}

/**
 * The green marker under an underlined bar, measured against the element
 * matching `selector` inside the bar and moved there with a transition.
 * Re-measured when `active` changes and whenever the bar or its items change
 * size: a tab count that loads, a font that swaps in, the sidebar folding.
 * With nothing matching (no page of the bar is open) there is no marker.
 */
const useSlidingMarker = (active: string, selector: string) => {
  const barRef = useRef<HTMLDivElement>(null);
  const [marker, setMarker] = useState<Marker | null>(null);

  const measure = useCallback(() => {
    const open = barRef.current?.querySelector<HTMLElement>(selector);
    setMarker(open ? { left: open.offsetLeft, width: open.offsetWidth } : null);
  }, [selector]);

  useEffect(measure, [active, measure]);
  useEffect(() => {
    const bar = barRef.current;
    if (!bar || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    // The row's items: one tab growing moves every tab after it.
    for (const item of bar.querySelectorAll("a, [data-slot=tabs-trigger]"))
      observer.observe(item);
    return () => observer.disconnect();
  }, [measure]);

  return { barRef, marker };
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
  const { barRef, marker } = useSlidingMarker(
    current ?? "",
    '[aria-current="page"]',
  );
  const Item = inPlace ? InPlaceLink : Link;
  return (
    <div ref={barRef} className={cn(SLIDING_BAR_CLASS, className)}>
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
  const { barRef, marker } = useSlidingMarker(active, '[data-state="active"]');
  return (
    <div ref={barRef} className={SLIDING_BAR_CLASS}>
      <TabsList
        variant="line"
        className={cn(
          // Each tab's own marker stays off: the one below is the marker.
          // Each tab is the box of a `SlidingNav` link (no top padding, no
          // border), so every bar, and `SlidingBarSkeleton`, is one height.
          "w-full justify-start gap-4 rounded-none border-b p-0 [&_[data-slot=tabs-trigger]]:flex-none [&_[data-slot=tabs-trigger]]:rounded-none [&_[data-slot=tabs-trigger]]:border-0 [&_[data-slot=tabs-trigger]]:px-1 [&_[data-slot=tabs-trigger]]:pt-0 [&_[data-slot=tabs-trigger]]:pb-2.5 [&_[data-slot=tabs-trigger]]:after:hidden [&_[data-slot=tabs-trigger]]:focus-visible:ring-inset [&_[data-slot=tabs-trigger]]:focus-visible:text-foreground",
          className,
        )}
        {...props}
      >
        {children}
      </TabsList>
      <SlidingMarker marker={marker} />
    </div>
  );
};
