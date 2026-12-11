"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { TabsList } from "@onecli/ui/components/tabs";
import { cn } from "@onecli/ui/lib/utils";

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

/** The row's own look: a hairline under it, the items spaced along it. */
const SLIDING_BAR_CLASS = "relative max-w-full overflow-x-auto";
const SLIDING_ROW_CLASS = "flex justify-start gap-4 border-b";
const SLIDING_ITEM_CLASS =
  "text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex items-center gap-1.5 px-1 pb-2.5 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2";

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
  className?: string;
}

/**
 * The same underlined bar for pages that are each their own address
 * (Settings, Dashboard | Activity): links, not tabs, so there is no tab
 * panel to point at and the open one is `aria-current="page"`. Next's
 * links prefetch, so a pick shows at once.
 */
export const SlidingNav = ({
  label,
  links,
  current,
  className,
}: SlidingNavProps) => {
  const { barRef, marker } = useSlidingMarker(
    current ?? "",
    '[aria-current="page"]',
  );
  return (
    <div ref={barRef} className={cn(SLIDING_BAR_CLASS, className)}>
      <nav aria-label={label} className={SLIDING_ROW_CLASS}>
        {links.map((link) => (
          <Link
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
          </Link>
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
 * list underneath keeps the roles and the keyboard.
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
          "justify-start gap-4 rounded-none border-b p-0 [&_[data-slot=tabs-trigger]]:flex-none [&_[data-slot=tabs-trigger]]:rounded-none [&_[data-slot=tabs-trigger]]:px-1 [&_[data-slot=tabs-trigger]]:pb-2.5 [&_[data-slot=tabs-trigger]]:after:hidden [&_[data-slot=tabs-trigger]]:focus-visible:ring-inset [&_[data-slot=tabs-trigger]]:focus-visible:text-foreground",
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
