"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { cn } from "@onecli/ui/lib/utils";
import { NAVIGATION_START_EVENT } from "./navigation-events";

/** How long a navigation may take before the bar shows: one that lands
 *  sooner (a prefetched page, its skeleton) draws nothing. */
export const SHOW_AFTER_MS = 150;
/** A navigation that never lands (the server is gone, a hard reload is
 *  coming) does not leave the bar up for good. */
export const GIVE_UP_AFTER_MS = 15_000;
/** How long the finished bar takes to fill and fade. */
const FINISH_MS = 450;

type Phase = "idle" | "waiting" | "loading" | "finishing";

const BAR_STYLE: Record<Phase, React.CSSProperties> = {
  idle: { transform: "scaleX(0)", opacity: 0, transition: "none" },
  waiting: { transform: "scaleX(0)", opacity: 0, transition: "none" },
  // Fast at first, then slower and slower: it never claims to be done.
  loading: {
    transform: "scaleX(0.85)",
    opacity: 1,
    transition:
      "transform 10s cubic-bezier(0.08, 0.8, 0.2, 1), opacity 150ms ease-out",
  },
  finishing: {
    transform: "scaleX(1)",
    opacity: 0,
    transition: "transform 200ms ease-out, opacity 250ms ease-in 150ms",
  },
};

/**
 * A thin brand-green bar across the top of the window while a page is on
 * its way: the click is heard even when the next page needs a moment
 * (a link the router had not prefetched yet, a `router.push` from search
 * or after a create). It starts with the router (`onRouterTransitionStart`,
 * in `instrumentation-client.ts`) and ends when the address changes.
 *
 * Most moves land on a prefetched skeleton at once, so the bar waits
 * `SHOW_AFTER_MS` before it shows anything. Decoration only: the
 * skeletons tell assistive tech what is loading. With reduced motion it
 * appears and goes without sliding.
 */
export const NavigationProgress = () => {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const [phase, setPhase] = useState<Phase>("idle");
  // The phase as the timers and listeners see it, between renders.
  const current = useRef<Phase>("idle");
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const go = useCallback((next: Phase) => {
    current.current = next;
    setPhase(next);
  }, []);
  const clearTimers = useCallback(() => {
    for (const timer of timers.current) clearTimeout(timer);
    timers.current = [];
  }, []);
  const later = useCallback((ms: number, then: () => void) => {
    timers.current.push(setTimeout(then, ms));
  }, []);

  useEffect(() => {
    const onStart = () => {
      clearTimers();
      if (current.current !== "loading") go("waiting");
      later(SHOW_AFTER_MS, () => {
        if (current.current === "waiting") go("loading");
      });
      later(GIVE_UP_AFTER_MS, () => go("idle"));
    };
    window.addEventListener(NAVIGATION_START_EVENT, onStart);
    return () => {
      window.removeEventListener(NAVIGATION_START_EVENT, onStart);
      clearTimers();
    };
  }, [clearTimers, go, later]);

  // The address changed: the page has landed (its skeleton, at least).
  useEffect(() => {
    clearTimers();
    if (current.current === "loading") {
      go("finishing");
      later(FINISH_MS, () => go("idle"));
    } else if (current.current !== "idle") {
      go("idle");
    }
  }, [pathname, search, clearTimers, go, later]);

  return (
    <div
      aria-hidden="true"
      data-slot="navigation-progress"
      data-phase={phase}
      className="pointer-events-none fixed inset-x-0 top-0 z-[100] h-0.5"
    >
      <div
        className={cn(
          "bg-brand h-full w-full origin-left",
          "motion-reduce:!transition-none",
        )}
        style={BAR_STYLE[phase]}
      />
    </div>
  );
};
