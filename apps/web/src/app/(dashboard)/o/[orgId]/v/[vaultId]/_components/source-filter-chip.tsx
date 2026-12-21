import { X } from "lucide-react";
import { InPlaceLink } from "@/lib/components/in-place-link";
import { SourcePickMark } from "@/lib/screens/sources/source-pick-mark";
import { sourceName } from "@/lib/screens/sources/source-providers";

export interface SourceFilterChipProps {
  provider: string;
  /** The same list without the filter. */
  clearHref: string;
}

/**
 * The secret manager a vault's Services are narrowed to (`?source=`), with
 * the link that shows them all again.
 */
export const SourceFilterChip = ({
  provider,
  clearHref,
}: SourceFilterChipProps) => {
  const name = sourceName(provider);
  return (
    <span className="bg-muted inline-flex h-7 items-center gap-1.5 border pr-0.5 pl-2 text-xs">
      <SourcePickMark provider={provider} />
      From {name}
      <InPlaceLink
        href={clearHref}
        aria-label={`Show all, not only from ${name}`}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex size-6 items-center justify-center outline-none focus-visible:ring-2"
      >
        <X aria-hidden="true" className="size-3.5" />
      </InPlaceLink>
    </span>
  );
};
