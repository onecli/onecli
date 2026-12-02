import { cn } from "@onecli/ui/lib/utils";

export interface OverviewCardProps extends Omit<
  React.ComponentProps<"section">,
  "title"
> {
  title: string;
  /** Small text at the top right: "Last 4 days", "Requests per item". */
  aside?: React.ReactNode;
}

/** One block of the Overview: a bordered card with its title row. */
export const OverviewCard = ({
  title,
  aside,
  className,
  children,
  ...props
}: OverviewCardProps) => {
  const id = `overview-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  return (
    <section
      aria-labelledby={id}
      className={cn(
        "bg-card flex flex-col gap-4 rounded-lg border p-4",
        className,
      )}
      {...props}
    >
      <div className="flex items-baseline justify-between gap-4">
        <h2 id={id} className="text-sm font-medium">
          {title}
        </h2>
        {aside ? (
          <div className="text-muted-foreground text-xs">{aside}</div>
        ) : null}
      </div>
      {children}
    </section>
  );
};
