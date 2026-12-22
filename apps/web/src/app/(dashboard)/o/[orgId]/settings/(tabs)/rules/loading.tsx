import { OrgRulesSkeleton } from "@/lib/screens/org-rules/org-rules-skeleton";

/**
 * Settings > Rules while it loads, in its own picture. Its own boundary,
 * not only the one on `(tabs)`: Next prefetches a page down to a
 * boundary inside it, so this one makes the tab's click instant.
 */
export default function RulesLoading() {
  return <OrgRulesSkeleton />;
}
