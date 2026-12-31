import { cn } from "@onecli/ui/lib/utils";

/**
 * The Overview's totals as one card: three cells across with a hairline
 * between them, one under another on a narrow screen with a hairline over
 * each but the first. Its cells are `StatTile`s, loaded or loading, so the
 * strip and its placeholder are one shape.
 */
export const TotalsStrip = ({
  className,
  ...props
}: React.ComponentProps<"dl">) => (
  <dl
    className={cn(
      "bg-card grid grid-cols-1 rounded-lg border sm:grid-cols-3 [&>div]:border-border-soft [&>div:nth-child(n+2)]:border-t sm:[&>div:nth-child(n+2)]:border-t-0 sm:[&>div:nth-child(n+2)]:border-l",
      className,
    )}
    {...props}
  />
);
