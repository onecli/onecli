"use client";

import { Fragment } from "react";
import { cn } from "@onecli/ui/lib/utils";

/** One step down: a 1Password vault, then an item in it. */
export interface Crumb {
  id: string;
  name: string;
}

export interface OnePasswordPathProps {
  trail: readonly Crumb[];
  /** Go back to the step that shows what is inside `trail`. */
  onBack: (trail: Crumb[]) => void;
}

const PARTS = ["vault", "item", "field"] as const;

/**
 * The `op://vault/item/field` path being made, in mono. A filled part is a
 * button back to its step, the part being picked is underlined, the rest wait.
 */
export const OnePasswordPath = ({ trail, onBack }: OnePasswordPathProps) => (
  <nav
    aria-label="Path"
    className="bg-muted/40 flex items-center gap-1 overflow-hidden px-2.5 py-1.5 font-mono text-[13px]"
  >
    <span className="text-muted-foreground shrink-0">op://</span>
    {PARTS.map((part, index) => {
      const crumb = trail[index];
      return (
        <Fragment key={part}>
          {index > 0 ? (
            <span aria-hidden="true" className="text-muted-foreground/50">
              /
            </span>
          ) : null}
          {crumb ? (
            <button
              type="button"
              onClick={() => onBack(trail.slice(0, index))}
              className="hover:text-brand focus-visible:ring-ring/30 max-w-[8rem] truncate outline-none focus-visible:ring-[3px]"
            >
              {crumb.name}
            </button>
          ) : (
            <span
              aria-current={index === trail.length ? "step" : undefined}
              className={cn(
                "shrink-0",
                index === trail.length
                  ? "text-foreground border-brand border-b font-medium"
                  : "text-muted-foreground",
              )}
            >
              {part}
            </span>
          )}
        </Fragment>
      );
    })}
  </nav>
);
