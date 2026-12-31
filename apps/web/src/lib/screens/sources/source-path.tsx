"use client";

import { Fragment } from "react";
import { cn } from "@onecli/ui/lib/utils";

/** One step down: a folder that was opened, by its id and name. */
export interface Crumb {
  id: string;
  name: string;
}

export interface SourcePathProps {
  /** What the path opens with (`op://`), when its parts spell a reference. */
  scheme?: string;
  /** The word for each step, in order: "vault", "item", "field". */
  parts: readonly string[];
  trail: readonly Crumb[];
  /** Go back to the step that shows what is inside `trail`. */
  onBack: (trail: Crumb[]) => void;
}

/**
 * The path being made through a secret manager, in mono: `op://vault/item/field`.
 * A filled part is a button back to its step, the part being picked is
 * underlined, the rest wait.
 */
export const SourcePath = ({
  scheme,
  parts,
  trail,
  onBack,
}: SourcePathProps) => (
  <nav
    aria-label="Path"
    className="bg-muted/40 flex items-center gap-1 overflow-hidden px-2.5 py-1.5 font-mono text-[13px]"
  >
    {scheme ? (
      <span className="text-muted-foreground shrink-0">{scheme}</span>
    ) : null}
    {parts.map((part, index) => {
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
