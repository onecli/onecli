import { cn } from "@onecli/ui/lib/utils";

export interface FactProps extends React.ComponentProps<"dd"> {
  /** What the value is: "Vault", "Added". */
  term: string;
}

/**
 * One term and its value in a key and value list (a `dl`): the term on the
 * left, the value beside it, stacked on a phone. Every prop but `term`
 * goes to the value. The list draws the lines between them.
 */
export const Fact = ({ term, className, ...props }: FactProps) => (
  <div className="grid gap-1 py-3 sm:grid-cols-[8rem_1fr] sm:items-center sm:gap-4">
    <dt className="text-muted-foreground text-sm">{term}</dt>
    <dd className={cn("min-w-0", className)} {...props} />
  </div>
);
