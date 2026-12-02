import { SectionSkeleton } from "@/lib/dashboard/shell/section-skeleton";

/**
 * Any page under `/o/[orgId]` before its own skeleton has arrived: a page
 * the router had not prefetched yet (a `router.push` from search or after a
 * create, a link that was never on screen), or an old address that only
 * forwards. The shell stays; the page column shows a plain skeleton that
 * names no page, so it is never the wrong page's picture. Every page has
 * its own `loading.tsx` too, drawn as soon as it is there.
 */
export default function OrgLoading() {
  return <SectionSkeleton label="Loading page" />;
}
