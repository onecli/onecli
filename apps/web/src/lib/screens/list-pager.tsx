"use client";

import { useRef } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { buttonVariants } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from "@onecli/ui/components/pagination";
import { pushUrl } from "@/lib/shallow-url";

export interface ListPagerProps {
  /** What the list holds, for the labels: "vaults". */
  noun: string;
  /** "1 to 50", or null when the page's place is not known. */
  range: string | null;
  /** The rows on screen are the last page's, and this page is loading:
   *  the text must not number rows that are not shown yet. */
  loading?: boolean;
  /** The page before, or null on the first page. */
  previousHref: string | null;
  /** The first page, offered when the page before is not known. */
  firstHref: string | null;
  nextHref: string | null;
  /** The person asked for the next page: for a list that remembers where
   *  each page starts. */
  onNext?: () => void;
}

/**
 * Previous or Next when there is no page that way. Not a link (there is
 * nowhere to go), so a disabled button: a button may carry a name, which
 * an `<a>` without `href` may not (axe aria-prohibited-attr). Drawn like
 * the shadcn link beside it.
 */
const OffStep = ({ dir }: { dir: "previous" | "next" }) => (
  <button
    type="button"
    disabled
    aria-disabled="true"
    aria-label={`Go to ${dir} page`}
    className={cn(
      buttonVariants({ variant: "ghost", size: "default" }),
      "gap-1 px-2.5 opacity-50",
      dir === "previous" ? "sm:pl-2.5" : "sm:pr-2.5",
    )}
  >
    {dir === "previous" ? <ChevronLeft aria-hidden="true" /> : null}
    <span className="hidden sm:block">
      {dir === "previous" ? "Previous" : "Next"}
    </span>
    {dir === "next" ? <ChevronRight aria-hidden="true" /> : null}
  </button>
);

/** A plain left click. Anything else (a new tab, a new window) is the
 *  browser's to handle. */
const plainClick = (event: React.MouseEvent): boolean =>
  event.button === 0 &&
  !event.metaKey &&
  !event.ctrlKey &&
  !event.shiftKey &&
  !event.altKey;

/** The sticky top bar's height, and a little air under it. */
const TOP_CLEARANCE = 64;

/**
 * Previous and Next for a cursor-paged list, with the rows it shows. The
 * links are real URLs (the cursor is in them), so a new tab or a copied
 * link works. A plain click moves the URL in place (`pushUrl`): the list
 * reads the cursor in the browser, so the next page starts loading on the
 * click, with no server render to wait for. When the list's top has gone
 * up under the top bar, it comes back into view, as a page load would.
 */
export const ListPager = ({
  noun,
  range,
  loading = false,
  previousHref,
  firstHref,
  nextHref,
  onNext,
}: ListPagerProps) => {
  const root = useRef<HTMLDivElement>(null);
  const go =
    (href: string, before?: () => void) => (event: React.MouseEvent) => {
      if (!plainClick(event)) return;
      event.preventDefault();
      before?.();
      pushUrl(href);
      const list = root.current?.parentElement;
      if (!list) return;
      const { top } = list.getBoundingClientRect();
      if (top < TOP_CLEARANCE) window.scrollBy({ top: top - TOP_CLEARANCE });
    };

  return (
    <div
      ref={root}
      className="flex flex-wrap items-center justify-between gap-3"
    >
      <p className="text-muted-foreground text-sm" aria-live="polite">
        {loading
          ? `Loading ${noun}…`
          : range
            ? `Showing ${range}`
            : `Showing a later page of ${noun}`}
      </p>
      <Pagination
        aria-label={`Pages of ${noun}`}
        className="mx-0 w-auto justify-end"
      >
        <PaginationContent>
          {firstHref ? (
            <PaginationItem>
              <PaginationLink
                href={firstHref}
                size="default"
                onClick={go(firstHref)}
              >
                First page
              </PaginationLink>
            </PaginationItem>
          ) : (
            <PaginationItem>
              {previousHref ? (
                <PaginationPrevious
                  href={previousHref}
                  onClick={go(previousHref)}
                />
              ) : (
                <OffStep dir="previous" />
              )}
            </PaginationItem>
          )}
          <PaginationItem>
            {nextHref ? (
              <PaginationNext href={nextHref} onClick={go(nextHref, onNext)} />
            ) : (
              <OffStep dir="next" />
            )}
          </PaginationItem>
        </PaginationContent>
      </Pagination>
    </div>
  );
};
