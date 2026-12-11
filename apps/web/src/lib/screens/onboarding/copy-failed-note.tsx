import { cn } from "@onecli/ui/lib/utils";

/** What a prompt's copy button says when the browser would not copy. */
export const CopyFailedNote = ({
  className,
  ...props
}: React.ComponentProps<"p">) => (
  <p
    role="alert"
    className={cn("text-destructive text-sm", className)}
    {...props}
  >
    Could not copy. Select the prompt and copy it by hand.
  </p>
);
