"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { Check, ChevronRight, X } from "lucide-react";
import { useSidebar } from "@onecli/ui/components/sidebar";
import { cn } from "@onecli/ui/lib/utils";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { useGetStartedProgress } from "@/hooks/use-get-started-progress";
import {
  SETUP_STEPS,
  SETUP_STEP_WORDS,
  isStepDone,
  setupCount,
  getStartedClosedKey,
  setupStepHref,
} from "@/lib/get-started";

export interface ScreensGetStartedProps {
  orgId: string;
  /** The open vault, whose setup this is. The sidebar draws one card for
   *  each vault (`key`), so what a card saw is its own vault's. */
  vaultId: string;
}

/** A focus ring drawn inside a row, so the card's border never clips it. */
const ROW_FOCUS =
  "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring";

/**
 * Get started: a card at the bottom of the sidebar with the three things a
 * vault needs before an agent can work. Each step links to where it is
 * done, and ticks itself when the vault has it (`useGetStartedProgress`). It
 * goes when the person closes it, and is not drawn for a vault that was
 * set up before it was ever seen. Folded to icons, it is a small button
 * with a bar for each step.
 *
 * Nothing is drawn until every step has answered: a step that is done is
 * never shown as open.
 */
export const ScreensGetStarted = ({
  orgId,
  vaultId,
}: ScreensGetStartedProps) => {
  const headingId = useId();
  const { state, isMobile, setOpen, setOpenMobile } = useSidebar();
  const folded = state === "collapsed" && !isMobile;
  const [closed, storeClosed] = useLocalStorage(getStartedClosedKey(orgId));
  const progress = useGetStartedProgress(vaultId, closed === null);

  const done = progress
    ? SETUP_STEPS.filter((step) => isStepDone(progress, step)).length
    : 0;
  const complete = done === SETUP_STEPS.length;
  // "Setup done" is for a person who saw the card with something left,
  // and then finished it: never for a vault that was set up already. Set
  // while drawing, so the card never blinks out between the last tick and
  // "Setup done".
  const [sawOpen, setSawOpen] = useState(false);
  if (progress !== undefined && !complete && !sawOpen) setSawOpen(true);

  if (closed !== null || progress === undefined) return null;
  if (complete && !sawOpen) return null;

  const count = setupCount(done);
  if (folded) {
    return (
      <button
        type="button"
        aria-label={`Get started, ${count}`}
        title={`Get started, ${count}`}
        onClick={() => setOpen(true)}
        className="bg-brand-wash border-brand-ink/20 hover:border-brand-ink focus-visible:ring-sidebar-ring flex size-8 items-center justify-center gap-[3px] border outline-none focus-visible:ring-2"
      >
        {SETUP_STEPS.map((step, index) => (
          <span
            key={step}
            aria-hidden="true"
            className={cn(
              "h-3 w-1",
              index < done ? "bg-brand-ink" : "bg-brand-ink/20",
            )}
          />
        ))}
      </button>
    );
  }

  const current = SETUP_STEPS.find((step) => !isStepDone(progress, step));
  return (
    <section
      aria-labelledby={headingId}
      className="bg-brand-wash border-brand-ink/20 text-foreground motion-safe:animate-in motion-safe:fade-in border motion-safe:duration-200"
    >
      <div className="flex h-9 items-center gap-2 pr-1 pl-3">
        <h2 id={headingId} className="flex-1 text-[13px] font-semibold">
          Get started
        </h2>
        <span className="text-muted-foreground text-xs tabular-nums">
          {count}
        </span>
        <button
          type="button"
          aria-label="Close Get started"
          onClick={() => storeClosed("1")}
          className={cn(
            "text-muted-foreground hover:bg-brand-ink/10 hover:text-foreground grid size-7 place-items-center",
            ROW_FOCUS,
          )}
        >
          <X className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>
      {/* One segment for each step, filled for each one done. */}
      <div aria-hidden="true" className="grid grid-cols-3 gap-[3px] px-3 pb-2">
        {SETUP_STEPS.map((step, index) => (
          <span
            key={step}
            data-filled={index < done}
            className={cn(
              "h-[3px]",
              index < done ? "bg-brand-ink" : "bg-brand-ink/20",
            )}
          />
        ))}
      </div>
      {complete ? (
        <div role="status" className="px-3 pt-0.5 pb-3.5">
          <p className="text-[13px] leading-[18px] font-semibold">Setup done</p>
          <p className="text-muted-foreground mt-0.5 text-xs leading-4">
            Your agent can work now.
          </p>
        </div>
      ) : (
        <ol className="pb-1.5">
          {SETUP_STEPS.map((step, index) => {
            const words = SETUP_STEP_WORDS[step];
            const isDone = isStepDone(progress, step);
            const isCurrent = step === current;
            return (
              <li
                key={step}
                data-state={
                  isDone ? "done" : isCurrent ? "current" : "upcoming"
                }
                className="after:bg-brand-ink/30 relative after:absolute after:top-[26px] after:-bottom-1 after:left-[20.5px] after:w-px last:after:hidden"
              >
                <Link
                  href={setupStepHref(orgId, vaultId, step, progress)}
                  aria-current={isCurrent ? "step" : undefined}
                  onClick={() => setOpenMobile(false)}
                  className={cn(
                    "group/step hover:bg-brand-ink/10 relative flex items-start gap-2.5 py-1.5 pr-2.5 pl-3",
                    ROW_FOCUS,
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "relative z-10 grid size-[18px] flex-none place-items-center text-[11px] font-semibold tabular-nums",
                      isDone
                        ? "border-brand-ink text-brand-ink border"
                        : isCurrent
                          ? "bg-brand-ink text-brand-wash"
                          : "border-brand-ink/30 text-muted-foreground border",
                    )}
                  >
                    {isDone ? (
                      <Check className="size-3" strokeWidth={2} />
                    ) : (
                      index + 1
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn(
                        "block text-[13px] leading-[18px]",
                        isCurrent
                          ? "font-semibold"
                          : "text-muted-foreground group-hover/step:text-foreground",
                      )}
                    >
                      {words.title}
                      <span className="sr-only">
                        {isDone ? ": done" : ": not done"}
                      </span>
                    </span>
                    {isCurrent ? (
                      <span className="text-muted-foreground mt-0.5 block text-xs leading-4 text-balance">
                        {words.help}
                      </span>
                    ) : null}
                  </span>
                  <ChevronRight
                    aria-hidden="true"
                    strokeWidth={1.5}
                    className="text-muted-foreground absolute top-2 right-2.5 size-3.5 -translate-x-[3px] opacity-0 transition-[opacity,transform] duration-150 group-hover/step:translate-x-0 group-hover/step:opacity-100 motion-reduce:transition-none"
                  />
                </Link>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
};
