import { ArrowUpRight, Check } from "lucide-react";
import { Card } from "@onecli/ui/components/card";

export const CLOUD_PRICING_URL = "https://onecli.sh/pricing";

/** Keeps the card a short read. */
export const MAX_CLOUD_POINTS = 4;

export interface AvailableOnCloudCardProps {
  /** What the reader could do there, as one sentence. */
  children: React.ReactNode;
  /** The page's plain name, for example "Single sign-on". */
  title?: string;
  /** One short line each; only the first four show. */
  points?: readonly string[];
}

/**
 * Stands in for a page this build does not have, wherever the menu still
 * offers it. A link out to the hosted product, with no feature code behind it.
 */
export const AvailableOnCloudCard = ({
  children,
  title,
  points = [],
}: AvailableOnCloudCardProps) => {
  const shown = points.slice(0, MAX_CLOUD_POINTS);
  return (
    <Card className="gap-3 p-5">
      <div className="flex flex-col gap-1">
        <p className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
          Available on OneCLI Cloud
        </p>
        {title && (
          <h2 className="text-base font-medium text-balance">{title}</h2>
        )}
        <p className="text-muted-foreground text-sm text-pretty">{children}</p>
      </div>
      {shown.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {shown.map((point) => (
            <li key={point} className="flex items-start gap-2 text-sm">
              <Check
                aria-hidden
                className="text-muted-foreground mt-0.5 size-4 shrink-0"
              />
              <span>{point}</span>
            </li>
          ))}
        </ul>
      )}
      <a
        href={CLOUD_PRICING_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="text-foreground decoration-muted-foreground/50 hover:decoration-foreground focus-visible:ring-ring inline-flex w-fit items-center gap-1 rounded-sm text-sm font-medium underline underline-offset-2 transition-[text-decoration-color] focus-visible:ring-2 focus-visible:outline-none"
      >
        See OneCLI Cloud
        <ArrowUpRight aria-hidden className="size-3.5" />
        <span className="sr-only">(opens in a new tab)</span>
      </a>
    </Card>
  );
};
