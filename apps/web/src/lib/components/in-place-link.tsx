"use client";

import { plainClick } from "@/lib/plain-click";
import { pushUrl } from "@/lib/shallow-url";

export interface InPlaceLinkProps extends React.ComponentProps<"a"> {
  href: string;
}

/**
 * A link to another state of the page on screen: a tab, a filter, a panel
 * over it. Its address is real, so a new tab or a copied link opens the
 * same state. A plain click moves the address in place (`pushUrl`): the
 * page reads it in the browser and changes on the click, with no server
 * render to wait for, and the page keeps its scroll. Another page is
 * `<Link>`'s.
 */
export const InPlaceLink = ({ href, onClick, ...props }: InPlaceLinkProps) => (
  <a
    href={href}
    onClick={(event) => {
      onClick?.(event);
      if (event.defaultPrevented || !plainClick(event)) return;
      event.preventDefault();
      pushUrl(href);
    }}
    {...props}
  />
);
