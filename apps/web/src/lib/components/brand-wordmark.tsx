import Image from "next/image";
import { cn } from "@onecli/ui/lib/utils";

/** The drawing is 6908 x 1496 (about 4.62:1), so the height follows the width. */
const ASPECT = 1496 / 6908;

export interface BrandWordmarkProps {
  /** Width in px. */
  width?: number;
  /** For the first screen a visitor sees, so the browser fetches it early. */
  preload?: boolean;
  className?: string;
}

/** The OneCLI mark and word as one image, in the form each theme reads. */
export const BrandWordmark = ({
  width = 120,
  preload = false,
  className,
}: BrandWordmarkProps) => {
  const height = Math.round(width * ASPECT);
  return (
    <span className={cn("inline-flex shrink-0", className)}>
      <Image
        src="/onecli-full-logo.png"
        alt="OneCLI"
        width={width}
        height={height}
        preload={preload}
        className="dark:hidden"
      />
      <Image
        src="/onecli-full-logo-dark.png"
        alt="OneCLI"
        width={width}
        height={height}
        preload={preload}
        className="hidden dark:block"
      />
    </span>
  );
};
