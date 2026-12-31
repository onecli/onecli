import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import { CutTextTip } from "./cut-text-tip";
import { InPlaceLink } from "./in-place-link";
import { TEXT_LINK_CLASS } from "./text-link-class";

/** What a list may add to the name's link: prefetching on intent. */
export type RowNameLinkProps = Pick<
  React.ComponentProps<"a">,
  "onPointerEnter" | "onPointerLeave" | "onFocus"
>;

export interface RowNameProps {
  /** The name: a person's or an agent's own words, drawn as text. */
  name: string;
  /** The picture before the name. Its own class hides it on a phone,
   *  where the name needs the room more. */
  tile: React.ReactNode;
  /** Where the row opens. Left out, the name is not a link. */
  href?: string;
  /** `href` is the page on screen with a panel over it: a click opens it
   *  in place. Left out, `href` is another page. */
  inPlace?: boolean;
  /** How many lines the name may take before it is cut. */
  lines?: 1 | 2;
  /** More on the name's line, after it: tags, badges. */
  tags?: React.ReactNode;
  linkProps?: RowNameLinkProps;
  /** The lines under the name. */
  children?: React.ReactNode;
}

const CUT = { 1: "truncate", 2: "line-clamp-2 break-words" } as const;

/**
 * The name of a list's row (a service, a session, a machine, a vault):
 * its picture, its name with its tags, and the lines under it.
 *
 * With somewhere to open, the link reaches over the whole place, and under
 * the pointer or the keyboard the name is underlined and an arrow shows at
 * the place's end. A button among the tags is its own place: on it, no
 * arrow shows. A name cut short shows whole in a tooltip.
 */
export const RowName = ({
  name,
  tile,
  href,
  inPlace = false,
  lines = 1,
  tags,
  linkProps,
  children,
}: RowNameProps) => {
  const NameLink = inPlace ? InPlaceLink : Link;
  const text = cn("min-w-0 text-sm font-medium", CUT[lines]);
  return (
    <div className="group/name relative flex min-w-0 items-center gap-3">
      {tile}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 whitespace-normal">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <CutTextTip text={name}>
            {href ? (
              <NameLink
                href={href}
                className={cn(
                  TEXT_LINK_CLASS,
                  text,
                  "after:absolute after:inset-0",
                )}
                {...linkProps}
              >
                {name}
              </NameLink>
            ) : (
              <span className={text}>{name}</span>
            )}
          </CutTextTip>
          {tags}
        </div>
        {children}
      </div>
      {href ? (
        <ChevronRight
          aria-hidden="true"
          className="text-muted-foreground hidden size-4 shrink-0 opacity-0 transition-[opacity,translate] duration-150 ease-out group-has-[a:hover]/name:opacity-100 group-has-[a:focus-visible]/name:opacity-100 motion-safe:group-has-[a:hover]/name:translate-x-0.5 motion-reduce:transition-none sm:block"
        />
      ) : null}
    </div>
  );
};
