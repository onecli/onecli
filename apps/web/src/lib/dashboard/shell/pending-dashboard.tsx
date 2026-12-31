"use client";

import { usePathname } from "next/navigation";
import { isRedirectOnlyPath } from "@/lib/dashboard/redirect-only-routes";
import { ScreensShellSkeleton } from "@/lib/dashboard/screens-shell/screens-shell-skeleton";
import { PendingLanding } from "./pending-landing";

/**
 * The dashboard while it gets ready to draw (sign-in resolving, the session
 * check, the home page working out where to land): the shell's skeleton,
 * shaped by the URL being opened, so a first load reads as one page filling
 * in, never a spinner, a blank shell and then a different skeleton.
 *
 * - The home page and an address that only forwards (the short link
 *   `/v/<vaultId>` included): `PendingLanding`, as their page is not known
 *   until the answer is in.
 * - Anything else (`/o/<orgId>/...`, `/account`): the shell's own
 *   skeleton, as every page that renders draws the shell, with `page` in
 *   its panel: the page's own skeleton, so the page lands where it stood.
 *   Left out: a generic page of blocks.
 */
export const PendingDashboard = ({ page }: { page?: React.ReactNode }) => {
  const pathname = usePathname();
  if (pathname === "/" || isRedirectOnlyPath(pathname)) {
    return <PendingLanding />;
  }
  return <ScreensShellSkeleton body={page} />;
};
