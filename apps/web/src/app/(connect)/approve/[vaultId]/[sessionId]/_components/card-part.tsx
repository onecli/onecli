import { cn } from "@onecli/ui/lib/utils";

/**
 * One part of the request's card, and of its skeleton: both have the same
 * edges, so the card lands where its skeleton stood. A phone and a short
 * screen get narrower ones, which leaves the room to the request.
 */
export const CardPart = ({
  className,
  ...props
}: React.ComponentProps<"div">) => (
  <div
    className={cn("px-5 py-4 max-sm:px-4 short:py-2", className)}
    {...props}
  />
);
