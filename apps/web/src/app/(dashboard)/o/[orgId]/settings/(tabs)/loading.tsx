import { SectionSkeleton } from "@/lib/dashboard/shell/section-skeleton";

/**
 * A Settings tab while it loads. The layout's title and tab bar stay on
 * screen (a layout is not inside its own loading boundary), so only the
 * tab's body is a skeleton.
 */
export default function SettingsTabLoading() {
  return <SectionSkeleton label="Loading settings" />;
}
