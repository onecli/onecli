import { Check } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";

export interface NumberedStepProps {
  n: number;
  title: string;
  /** Marked done: a check instead of its number. */
  done?: boolean;
  children: React.ReactNode;
}

/** One of a short list of things to do, in order: its number, its title,
 *  and what to do. */
export const NumberedStep = ({
  n,
  title,
  done = false,
  children,
}: NumberedStepProps) => (
  <li className="grid min-w-0 grid-cols-[1.5rem_minmax(0,1fr)] gap-3">
    <span
      aria-hidden="true"
      className={cn(
        "flex size-6 items-center justify-center text-xs font-semibold transition-colors",
        done
          ? "bg-brand text-brand-foreground"
          : "bg-foreground text-background",
      )}
    >
      {done ? <Check className="size-3.5" /> : n}
    </span>
    <div className="flex min-w-0 flex-col gap-2">
      <h3 className="mt-0.5 text-sm font-semibold">{title}</h3>
      {children}
    </div>
  </li>
);
