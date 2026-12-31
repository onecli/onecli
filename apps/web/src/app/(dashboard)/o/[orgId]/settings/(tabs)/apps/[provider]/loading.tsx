import { OrgAppSkeleton } from "@/lib/screens/org-apps/org-app-skeleton";

/**
 * One app's own OAuth app while the page loads, in its own boundary so the
 * link from App config prefetches it.
 */
export default function AppLoading() {
  return <OrgAppSkeleton />;
}
