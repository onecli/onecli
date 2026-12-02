import { cn } from "@onecli/ui/lib/utils";

export interface QuickstartStepProps extends Omit<
  React.ComponentProps<"li">,
  "title"
> {
  step: number;
  title: string;
  /** One level under the card's own title. */
  level: "h3" | "h4";
}

/** One numbered step of the sign-in card: its number in a small box, its
 *  title beside it, and an optional line underneath the title. */
export const QuickstartStep = ({
  step,
  title,
  level: Title,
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
    <Title className="text-sm leading-5 font-medium">{title}</Title>
    {children ? <div className="col-start-2 pt-px">{children}</div> : null}
  </li>
);
