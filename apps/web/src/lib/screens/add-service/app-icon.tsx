import { cn } from "@onecli/ui/lib/utils";
import { AppMark } from "@/lib/components/app-mark";

export interface AppIconProps {
  icon: string;
  /** The icon for a dark background. null: `icon` is used on both. */
  darkIcon?: string | null;
  size?: number;
  className?: string;
}

/**
 * An app's or a provider's mark (`AppMark`), in a small tile. The name
 * always stands beside it, so the tile says nothing to a screen reader.
 */
export const AppIcon = ({
  icon,
  darkIcon,
  size = 18,
  className,
}: AppIconProps) => {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "bg-background flex size-8 shrink-0 items-center justify-center rounded-md border",
        className,
      )}
    >
      <AppMark icon={icon} darkIcon={darkIcon} size={size} />
    </span>
  );
};
