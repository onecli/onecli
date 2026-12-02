import { cn } from "@onecli/ui/lib/utils";

/**
 * The Overview's totals as one card: four cells across with a hairline
 * between them, two by two on a narrow screen with a hairline over the
 * second row. Its cells are `StatTile`s, loaded or loading, so the strip
 * and its placeholder are one shape.
 */
export const TotalsStrip = ({
  className,
  ...props
}: React.ComponentProps<"dl">) => (
  <dl
    className={cn(
      "bg-card grid grid-cols-2 rounded-lg border sm:grid-cols-4 [&>div]:border-border-soft [&>div:nth-child(even)]:border-l [&>div:nth-child(n+3)]:border-t sm:[&>div:nth-child(n+2)]:border-l sm:[&>div:nth-child(n+3)]:border-t-0",
      className,
    )}
    {...props}
  />
);
