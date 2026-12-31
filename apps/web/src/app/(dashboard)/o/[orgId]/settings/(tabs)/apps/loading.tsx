import { OrgAppsSkeleton } from "@/lib/screens/org-apps/org-apps-skeleton";

/**
 * Settings > App config while it loads, in its own picture. Its own boundary,
 * not only the one on `(tabs)`: Next prefetches a page down to a
 * boundary inside it, so this one makes the tab's click instant.
 */
export default function AppsLoading() {
  return <OrgAppsSkeleton />;
}
