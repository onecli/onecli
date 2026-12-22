import * as React from "react";

import { cn } from "@onecli/ui/lib/utils";

// Local deviation to re-apply after `shadcn add`: `pointer-coarse:text-base`
// keeps the words 16px on a touch screen at any width, so iOS does not zoom
// the page when the field takes focus. A mouse keeps the generated size.
function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full rounded-md border border-input bg-card px-3 py-2 text-base transition-[color,border-color,box-shadow] outline-none placeholder:text-muted-foreground hover:border-foreground/20 focus-visible:border-brand/60 focus-visible:ring-[3px] focus-visible:ring-brand/15 dark:bg-input/20 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 md:text-sm pointer-coarse:text-base dark:bg-input/30 dark:aria-invalid:ring-destructive/40",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
