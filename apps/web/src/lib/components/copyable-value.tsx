"use client";

import { Check, Copy } from "lucide-react";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";

export interface CopyableValueProps {
  value: string;
  /** What the button does, for a screen reader: "Copy the ID". */
  copyLabel: string;
}

/**
 * A truncating monospace value with an inline copy button, for one row of
 * a list of facts: a service's id, a DNS record, a value to paste elsewhere.
 * It selects whole on a click, to copy by hand as well. Owns its own copied
 * state, so each instance flips independently.
 */
export const CopyableValue = ({ value, copyLabel }: CopyableValueProps) => {
  const { copied, copy } = useCopyToClipboard();
  const Icon = copied ? Check : Copy;

  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <code className="truncate font-mono select-all">{value}</code>
      <button
        type="button"
        onClick={() => void copy(value)}
        aria-label={copied ? "Copied" : copyLabel}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 touch-reach shrink-0 transition-colors outline-none focus-visible:ring-[3px]"
      >
        <Icon
          aria-hidden="true"
          className={copied ? "text-brand size-3.5" : "size-3.5"}
        />
      </button>
    </span>
  );
};
