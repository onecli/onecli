import { cn } from "@onecli/ui/lib/utils";

export interface AttentionMarkProps {
  className?: string;
}

/**
 * A small orange square: something here needs a person. It says nothing
 * to a screen reader: the row it marks says it in words.
 */
export const AttentionMark = ({ className }: AttentionMarkProps) => (
  <span
    data-slot="attention-mark"
    className={cn("bg-ask size-2 shrink-0", className)}
    aria-hidden="true"
  />
);
