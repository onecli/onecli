import { cn } from "@onecli/ui/lib/utils";

export interface StatTileProps extends React.ComponentProps<"div"> {
  label: string;
  value: React.ReactNode;
  /** A line beside the number ("Could not load"). None: the number alone. */
  detail?: React.ReactNode;
}

/**
 * One cell of the Overview's totals strip: a small muted label on its
 * own line, then the number, with a line beside it on the same baseline
 * when there is one ("Could not load"). The label, number and line stay
 * direct children of the group, as a `dl` wants them; the label takes the
 * full row so the other two share one. The strip draws the hairlines
 * between cells.
 */
export const StatTile = ({
  label,
  value,
  detail,
  className,
  ...props
}: StatTileProps) => (
  <div
    className={cn(
      "flex flex-wrap items-baseline gap-x-2 px-5 pt-3.5 pb-4",
      className,
    )}
    {...props}
  >
    <dt className="text-muted-foreground mb-0.5 basis-full text-[12.5px]">
      {label}
    </dt>
    <dd className="text-[22px] leading-tight font-semibold tracking-[-0.01em] tabular-nums">
      {value}
    </dd>
    {detail !== undefined ? (
      <dd className="text-muted-foreground text-[12.5px]">{detail}</dd>
    ) : null}
  </div>
);
