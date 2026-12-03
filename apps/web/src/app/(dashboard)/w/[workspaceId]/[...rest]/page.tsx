import { Suspense } from "react";
import { OldWorkspaceLink } from "@/lib/dashboard/old-workspace-link";
import { SectionSkeleton } from "@/lib/dashboard/shell/section-skeleton";

/**
 * Every old `/w/<id>/...` address the old pages no longer answer, sent on
 * to its 3.0 screen. The lookup
 * runs in the browser with the person's own session, the one place it
 * reaches `/v2` in both editions. A vault that is missing, one the person
 * cannot use and a failed lookup all show the same not found. `page.tsx`
 * one level up re-exports this for the bare `/w/<id>`.
 */
export default function OldWorkspacePage() {
  return (
    // The link reads an agent's `?connect=` in the browser.
    <Suspense fallback={<SectionSkeleton label="Opening the page" />}>
      <OldWorkspaceLink />
    </Suspense>
  );
}
