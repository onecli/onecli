import { cn } from "@onecli/ui/lib/utils";

export interface PictureNodeProps extends React.ComponentProps<"div"> {
  /** Its word under the box. */
  label: string;
}

/** One end of How it works: a box, and its word under it. */
export const PictureNode = ({
  label,
  className,
  children,
  ...props
}: PictureNodeProps) => (
  <div className="flex flex-col items-center gap-1.5">
    <div
      className={cn(
        "bg-card relative flex h-10 min-w-10 items-center justify-center gap-1.5 border px-2",
        className,
      )}
      {...props}
    >
      {children}
    </div>
    <span className="text-muted-foreground text-xs whitespace-nowrap">
      {label}
    </span>
  </div>
);
