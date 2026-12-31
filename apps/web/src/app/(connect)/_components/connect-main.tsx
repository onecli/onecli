import { cn } from "@onecli/ui/lib/utils";

/**
 * The column a page of this group draws in, its skeleton included: a
 * card's width, centred across by the layout. It stands at a fixed height
 * from the top, not in the middle of the screen, so when the page swaps
 * its skeleton for content of another height (a card with more rows, a
 * notice) the top stays put and only the bottom moves. `min-w-0`, so a
 * long word in it wraps instead of widening it.
 */
export const ConnectMain = ({
  className,
  ...props
}: React.ComponentProps<"main">) => (
  <main
    className={cn(
      "flex w-full max-w-lg min-w-0 flex-col gap-6 self-start sm:mt-[12vh]",
      className,
    )}
    {...props}
  />
);
