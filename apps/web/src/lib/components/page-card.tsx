import { cn } from "@onecli/ui/lib/utils";

/**
 * The one card of a page with no dashboard around it (approve, start
 * session, claim). Its skeleton draws the same card, so nothing moves or
 * changes its edge when the content lands. `min-w-0`, so a long word in
 * it wraps instead of widening it.
 */
export const PageCard = ({
  className,
  ...props
}: React.ComponentProps<"section">) => (
  <section
    className={cn(
      "bg-card min-w-0 rounded-lg border text-sm shadow-xs",
      className,
    )}
    {...props}
  />
);
