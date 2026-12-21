import { cn } from "@onecli/ui/lib/utils";

/**
 * The heading of a page with no dashboard around it: the pages a link
 * from an agent opens (approve, claim).
 */
export const PageTitle = ({
  className,
  ...props
}: React.ComponentProps<"h1">) => (
  <h1
    className={cn(
      "text-2xl font-semibold tracking-tight text-balance",
      className,
    )}
    {...props}
  />
);
