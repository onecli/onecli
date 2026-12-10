import { cn } from "@onecli/ui/lib/utils";

export interface StepMarkerProps {
  /** The steps, in order. */
  steps: readonly string[];
  /** The index of the step the person is on. */
  current: number;
}

/**
 * Where the person is in the flow, as the design draws it: a numbered box
 * per step, the current one filled, joined by short rules.
 */
export const StepMarker = ({ steps, current }: StepMarkerProps) => (
  <ol className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
    {steps.map((step, index) => {
      const on = index === current;
      return (
        <li
          key={step}
          aria-current={on ? "step" : undefined}
          className="flex items-center gap-3"
        >
          {index > 0 ? (
            <span aria-hidden="true" className="h-px w-8 bg-border" />
          ) : null}
          <span className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className={cn(
                "flex size-5 items-center justify-center rounded-sm border text-xs tabular-nums",
                on
                  ? "border-primary bg-primary text-primary-foreground"
                  : "text-muted-foreground",
              )}
            >
              {index + 1}
            </span>
            <span
              className={
                on ? "font-medium text-primary dark:text-foreground" : undefined
              }
            >
              {step}
            </span>
          </span>
        </li>
      );
    })}
  </ol>
);
