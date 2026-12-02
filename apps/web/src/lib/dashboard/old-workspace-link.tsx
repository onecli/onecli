"use client";

import { useEffect } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useOldWorkspaceLink } from "@/hooks/use-old-workspace-link";
import { readAgentConnect } from "@/lib/agent-connect-link";
import { SectionSkeleton } from "@/lib/dashboard/shell/section-skeleton";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";

/**
 * An old `/w/<id>/...` link, sent on to its 3.0 screen. In the browser, in
 * both editions, because that is where the person's session already
 * reaches `/v2`.
 *
 * Mounted by `app/(dashboard)/w/[workspaceId]/[...rest]/page.tsx`, for
 * every old address without a page of its own.
 *
 * It navigates only to the address the lookup built from ids the API
 * returned (`resolveOldWorkspaceLink`). A vault that is missing, one in
 * another organization and a failed lookup all show the same not found.
 * An agent's connect link (`?connect=<app>`) goes on to that app's connect.
 */
export const OldWorkspaceLink = () => {
  const pathname = usePathname();
  const router = useRouter();
  const connect = readAgentConnect(useSearchParams());
  const { data, isPending } = useOldWorkspaceLink(pathname, connect);
  const href = data?.kind === "go" ? data.href : null;

  // A navigation is a side effect of the answer, not a fetch.
  useEffect(() => {
    if (href !== null) router.replace(href);
  }, [href, router]);

  if (isPending || href !== null)
    return <SectionSkeleton label="Opening the page" />;
  return <ScreenNotFound />;
};
