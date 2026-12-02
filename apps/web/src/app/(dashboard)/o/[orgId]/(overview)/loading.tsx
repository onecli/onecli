import { OverviewSkeleton } from "../_components/overview-skeleton";

/**
 * The organization's overview while it loads (from the sidebar, or another
 * organization picked in the menu). In its own route group so the
 * overview's picture is drawn only for the overview: the organization's
 * own `loading.tsx`, one folder up, is what any page under it shows before
 * its own boundary has arrived.
 */
export default function OverviewLoading() {
  return <OverviewSkeleton />;
}
