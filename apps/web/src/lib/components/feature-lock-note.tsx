"use client";

import type { ReactNode } from "react";
import { useFeatureGate } from "@/lib/feature-gate";

export interface FeatureLockNoteProps {
  /** The locked feature: the button opens its upgrade dialog. */
  feature: string;
  /** On the words alone, for a control's `aria-describedby`. */
  id?: string;
  /** What the lock says, from the gate's own words. */
  children: ReactNode;
}

/** The line by a control the plan locks: what it says, and the options. */
export const FeatureLockNote = ({
  feature,
  id,
  children,
}: FeatureLockNoteProps) => {
  const { guard, words } = useFeatureGate();
  return (
    <p className="text-muted-foreground text-sm">
      <span id={id}>{children}</span>{" "}
      <button
        type="button"
        className="text-foreground focus-visible:ring-ring decoration-foreground/30 hover:decoration-foreground rounded-sm underline underline-offset-4 transition-colors outline-none focus-visible:ring-2"
        onClick={() => guard(feature)}
      >
        {words.seeOptions}
      </button>
    </p>
  );
};
