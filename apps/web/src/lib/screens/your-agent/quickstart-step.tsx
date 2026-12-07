import { cn } from "@onecli/ui/lib/utils";

export interface QuickstartStepProps extends Omit<
  React.ComponentProps<"li">,
  "title"
> {
  step: number;
  title: string;
}

/** One numbered step of the sign-in card: its number in a small box, its
 *  title beside it (one level under the card's h2), and a line or an
 *  action underneath the title. */
export const QuickstartStep = ({
  step,
  title,
  className,
  children,
  ...props
}: QuickstartStepProps) => (
  <li
    className={cn("grid grid-cols-[20px_minmax(0,1fr)] gap-x-2.5", className)}
    {...props}
  >
    <span
      aria-hidden="true"
      className="text-muted-foreground flex size-5 items-center justify-center rounded-md border text-[11px] tabular-nums"
    >
      {step}
    </span>
    <h3 className="text-sm leading-5 font-medium">{title}</h3>
    {children ? <div className="col-start-2 pt-px">{children}</div> : null}
  </li>
);
