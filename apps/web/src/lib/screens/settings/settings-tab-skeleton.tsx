import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { SettingsLine } from "./settings-line";
import { SettingsRowsSkeleton } from "./settings-rows-skeleton";

export interface SettingsTabSkeletonProps {
  /** What a screen reader hears while the tab loads. */
  label: string;
  /** The tab's line, in its own words: they need no read. */
  line: React.ReactNode;
  /** The line's action while it loads (a `ButtonSkeleton`). */
  action?: React.ReactNode;
  /** The tab's body while it loads. Left out: rows. */
  children?: React.ReactNode;
}

/**
 * A Settings tab while it loads: its real line (and its action's room),
 * then its body's skeleton. The tab's `loading.tsx`, a first load and the
 * tab's own first read draw it, so the tab is one picture until it lands.
 */
export const SettingsTabSkeleton = ({
  label,
  line,
  action,
  children,
}: SettingsTabSkeletonProps) => (
  <ScreenSkeleton label={label}>
    <SettingsLine action={action}>{line}</SettingsLine>
    {children ?? <SettingsRowsSkeleton />}
  </ScreenSkeleton>
);
