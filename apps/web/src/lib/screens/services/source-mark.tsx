import type { ServiceSource } from "@/lib/api/v2-sources";
import { AppMark } from "@/lib/components/app-mark";
import { sourceIcon, sourceName } from "@/lib/screens/sources/source-providers";

/** A list row's hint that a key reads its value from a secret manager:
 *  the manager's mark, named for a screen reader. */
export const SourceMark = ({ source }: { source: ServiceSource }) => {
  const icon = sourceIcon(source.provider);
  if (!icon) return null;
  return (
    <span
      role="img"
      aria-label={`From ${sourceName(source.provider)}`}
      title={`From ${sourceName(source.provider)}`}
      className="inline-flex shrink-0"
    >
      <AppMark icon={icon} size={12} />
    </span>
  );
};
