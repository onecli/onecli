import { cn } from "@onecli/ui/lib/utils";

/** The OneCLI `>>` mark, coloured by `currentColor`. */
export const BrandMark = ({
  className,
  ...props
}: React.ComponentProps<"svg">) => (
  <svg
    viewBox="0 0 23 17"
    fill="currentColor"
    aria-hidden="true"
    className={cn("shrink-0", className)}
    {...props}
  >
    <path d="M0 0h5l8 8.5-8 8.5h-5l8-8.5z" />
    <path d="M10 0h5l8 8.5-8 8.5h-5l8-8.5z" />
  </svg>
);
