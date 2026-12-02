import { cn } from "@onecli/ui/lib/utils";

export interface StateCellProps extends React.ComponentProps<"div"> {
  /** The state shown: default, hover, focus, disabled, loading, ... */
  state: string;
  /** Let the cell span the whole row (tables, charts, dialogs). */
  wide?: boolean;
  /** Stack the contents full width (form fields). */
  stack?: boolean;
}

/** One state of a component, with its name above it. */
export const StateCell = ({
  state,
  wide = false,
  stack = false,
  className,
  children,
  ...props
}: StateCellProps) => (
  <div
    data-state-cell={state}
    className={cn("min-w-0 space-y-2", wide && "col-span-full", className)}
    {...props}
  >
    <p className="text-muted-foreground text-xs">{state}</p>
    <div
      className={cn(
        "flex flex-wrap items-center gap-2",
        stack && "flex-col items-stretch",
      )}
    >
      {children}
    </div>
  </div>
);
